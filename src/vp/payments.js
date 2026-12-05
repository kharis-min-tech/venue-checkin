/**
 * Payments, reversals and adjustments. Ported from the reference's
 * src/lib/services/payments.ts.
 *
 * Two rules matter more than anything else in this feature:
 *
 *   1. The total paid against a request can never exceed the amount approved.
 *   2. A payment record is never changed or deleted. A mistake is corrected by
 *      a REVERSAL or an ADJUSTMENT row that points at the original, so the
 *      original figure, who entered it and when all survive.
 *
 * Rule 1 is enforced three times over, deliberately:
 *   - as a condition on the INSERT and on the UPDATE inside one batch, which
 *     is what makes two simultaneous payments safe without row locks;
 *   - by the paid_pence <= approved_pence CHECK constraint, which aborts the
 *     whole batch if a guard were ever wrong;
 *   - and by this module refusing before it starts, so the person gets a clear
 *     message rather than a conflict.
 * Rule 2 is enforced by the triggers in src/vp/ddl.js, which refuse UPDATE and
 * DELETE on vp_payments outright.
 *
 * The new status is computed in SQL, not JavaScript (`CASE WHEN paid_pence + ?
 * >= approved_pence …`), so that even when two payments are applied one after
 * the other the status matches the money actually recorded.
 */
import { clean, nowISO } from "../util.js";
import { all, first, guarded, runBatch, uuid } from "./db.js";
import { auditStatement } from "./audit.js";
import { queueStatement } from "./outbox.js";
import { ledgerStatement, emailPayload, getRequestById, requestView } from "./requests.js";
import { likePattern, normalizeTxRef } from "./normalize.js";
import { dateInZone } from "./dates.js";
import { formatMoney } from "./money.js";
import { PAYMENT_METHOD_LABELS } from "./labels.js";
import { assertTransition } from "./workflow.js";
import {
  NotFoundError, SharedReferenceWarning, UserError, isUniqueViolation
} from "./errors.js";

/**
 * Record a payment.
 *
 * data: { amountPence, paymentDate, method, transactionReference,
 *         proofDocumentId?, comments?, idempotencyKey, confirmSharedReference? }
 */
export async function recordPayment(env, row, data, admin, ctx) {
  const { settings, request, base } = ctx;
  // "Paid" is the common case of a wrong click here, and deserves a plainer
  // answer than the generic one the state machine would give.
  if (row.status === "PAID") throw new UserError("This request has already been paid in full.");
  assertTransition("payment", row.status);

  const approved = Number(row.approved_pence || 0);
  const paid = Number(row.paid_pence || 0);
  const amount = Math.round(Number(data.amountPence));
  const outstanding = approved - paid;

  if (!approved) throw new UserError("This request hasn't been approved yet, so there's nothing to pay.");
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new UserError("Enter the amount paid.", { amount: "Enter the amount paid" });
  }
  if (amount > outstanding) {
    throw new UserError(
      outstanding > 0
        ? `Only ${formatMoney(outstanding)} is left to pay on this request.`
        : `This request has already been paid in full.`,
      { amount: outstanding > 0 ? `${formatMoney(outstanding)} outstanding` : "Already paid in full" }
    );
  }

  const normalizedTxRef = normalizeTxRef(data.transactionReference);

  // Already recorded with this idempotency key? Say yes again rather than
  // paying twice — a double-tapped button must not become a double payment.
  const existing = await first(env, `SELECT id FROM vp_payments WHERE idempotency_key = ?`, data.idempotencyKey);
  if (existing) {
    return {
      alreadyRecorded: true,
      request: requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays }),
      payments: await listPayments(env, row.id)
    };
  }

  // The same bank transaction against the same request is refused by a partial
  // unique index. Against a DIFFERENT request it may be a genuine batch
  // payment, so it is raised once and can be confirmed.
  if (normalizedTxRef && !data.confirmSharedReference) {
    const elsewhere = await all(
      env,
      `SELECT p.id, p.request_id, p.amount_pence, r.reference
         FROM vp_payments p JOIN vp_requests r ON r.id = p.request_id
        WHERE p.normalized_tx_ref = ? AND p.kind = 'PAYMENT' AND p.request_id <> ?
        LIMIT 5`,
      normalizedTxRef, row.id
    );
    if (elsewhere.length) {
      throw new SharedReferenceWarning(
        elsewhere.map((e) => ({
          reference: e.reference,
          requestId: e.request_id,
          amountPence: Number(e.amount_pence)
        }))
      );
    }
  }

  const paymentId = uuid();
  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const effectiveDate = data.paymentDate;
  const guardRef = { requestId: row.id, opId };
  const willBePaidInFull = paid + amount >= approved;

  try {
    await runBatch(env, [
      // 1. The payment itself — written only if it still fits inside the
      //    approved amount at the moment the batch runs.
      guarded(
        env.DB.prepare(
          `INSERT INTO vp_payments
             (id, request_id, kind, amount_pence, currency_code, payment_date, method,
              transaction_reference, normalized_tx_ref, comments, recorded_by, recorded_at, idempotency_key)
           SELECT ?, r.id, 'PAYMENT', ?, r.currency_code, ?, ?, ?, ?, ?, ?, ?, ?
             FROM vp_requests r
            -- Guarded on the version, not on last_op_id: this statement runs
            -- BEFORE the update below stamps it. Both carry the same money
            -- condition, so within one batch they stand or fall together.
            WHERE r.id = ? AND r.version = ?
              AND r.status IN ('APPROVED','PARTIALLY_PAID')
              AND r.approved_pence IS NOT NULL
              AND r.paid_pence + ? <= r.approved_pence`
        ).bind(
          paymentId, amount, data.paymentDate, data.method,
          clean(data.transactionReference, 100) || null, normalizedTxRef || null,
          clean(data.comments, 2000) || null, admin.name, at, data.idempotencyKey,
          row.id, version, amount
        ),
        "Someone else has just recorded a payment on this request. Please reload and check the amount outstanding."
      ),
      // 2. The request's running total and status, under the same condition.
      //    SQL decides the status, so it always matches the money.
      guarded(
        env.DB.prepare(
          `UPDATE vp_requests
              SET last_op_id = ?5,
                  paid_pence = paid_pence + ?1,
                  status = CASE WHEN paid_pence + ?1 >= approved_pence THEN 'PAID' ELSE 'PARTIALLY_PAID' END,
                  paid_at = CASE WHEN paid_pence + ?1 >= approved_pence THEN ?2 ELSE paid_at END,
                  version = version + 1,
                  updated_at = ?2
            WHERE id = ?3 AND version = ?4
              AND status IN ('APPROVED','PARTIALLY_PAID')
              AND approved_pence IS NOT NULL
              AND paid_pence + ?1 <= approved_pence`
        ).bind(amount, at, row.id, version, opId),
        "Someone else has just recorded a payment on this request. Please reload and check the amount outstanding."
      ),
      // 3. Cash out, dated the day it actually left the account.
      ledgerStatement(env, {
        type: "PAYMENT", requestId: row.id, opId, paymentId,
        amountPence: amount, effectiveDate, actorName: admin.name,
        note: data.transactionReference ? `Ref ${clean(data.transactionReference, 100)}` : null
      }),
      // 4. Any proof of payment uploaded with it.
      data.proofDocumentId
        ? env.DB.prepare(
            `UPDATE vp_documents SET request_id = ?, payment_id = ?
              WHERE id = ? AND EXISTS (SELECT 1 FROM vp_requests WHERE id = ? AND last_op_id = ?)`
          ).bind(row.id, paymentId, data.proofDocumentId, row.id, opId)
        : null,
      env.DB.prepare(
        `INSERT INTO vp_status_history
           (id, request_id, from_status, to_status, actor_kind, actor_name, reason, created_at, effective_date)
         SELECT ?, r.id, ?, r.status, 'admin', ?, ?, ?, ?
           FROM vp_requests r
          WHERE r.id = ? AND r.last_op_id = ?`
      ).bind(
        uuid(), row.status, admin.name, `Paid ${formatMoney(amount)}`, at, effectiveDate, row.id, opId
      ),
      auditStatement(env, {
        actor: { kind: "admin", name: admin.name, request }, action: "payment.recorded",
        entityType: "payment", entityId: paymentId, reference: row.reference,
        summary: `${admin.name} recorded a payment of ${formatMoney(amount)} on ${row.reference}`,
        before: { paidPence: paid, status: row.status },
        after: {
          amountPence: amount, paymentDate: data.paymentDate,
          method: data.method, transactionReference: data.transactionReference
        },
        onlyIf: guardRef
      }),
      queueStatement(env, {
        template: willBePaidInFull ? "requestor_paid_in_full" : "requestor_payment_recorded",
        eventKey: `payment:${paymentId}`, requestId: row.id,
        to: row.email, toName: `${row.first_name} ${row.last_name}`.trim(), onlyIf: guardRef,
        payload: {
          ...emailPayload(row, base),
          status: willBePaidInFull ? "PAID" : "PARTIALLY_PAID",
          paidPence: paid + amount,
          amountPence: amount,
          outstandingPence: Math.max(0, approved - paid - amount),
          paymentDate: data.paymentDate,
          method: data.method,
          transactionReference: clean(data.transactionReference, 100)
        }
      })
    ]);
  } catch (err) {
    // Two retries of the same click can race past the check above; the UNIQUE
    // index settles it and the earlier one stands.
    if (isUniqueViolation(err) && /idempotency_key/i.test(err.message)) {
      return {
        alreadyRecorded: true,
        request: requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays }),
        payments: await listPayments(env, row.id)
      };
    }
    if (isUniqueViolation(err) && /normalized_tx_ref/i.test(err.message)) {
      throw new UserError(
        `Transaction ${clean(data.transactionReference, 100)} is already recorded against this request.`,
        { transactionReference: "Already recorded against this request" }
      );
    }
    throw err;
  }

  return {
    alreadyRecorded: false,
    request: requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays }),
    payments: await listPayments(env, row.id)
  };
}

/**
 * Correct a payment.
 *
 *   REVERSAL   — undoes what is left of one payment. No amount to enter.
 *   ADJUSTMENT — a signed amount, for a payment entered as the wrong figure.
 *
 * Neither touches the original row. Both are refused if they would take the
 * amount paid below zero, above the amount approved, or beyond what is left of
 * the payment being corrected.
 */
export async function recordCorrection(env, row, data, admin, ctx) {
  const { settings, request, base } = ctx;
  assertTransition("correction", row.status);

  const original = await first(
    env,
    `SELECT * FROM vp_payments WHERE id = ? AND request_id = ? AND kind = 'PAYMENT'`,
    data.originalPaymentId, row.id
  );
  if (!original) throw new NotFoundError("That payment isn't on this request.");

  const corrections = await first(
    env,
    `SELECT COALESCE(SUM(amount_pence), 0) AS v FROM vp_payments WHERE original_payment_id = ?`,
    original.id
  );
  const remainingOnPayment = Number(original.amount_pence) + Number(corrections.v);
  if (remainingOnPayment <= 0) {
    throw new UserError("That payment has already been reversed in full.");
  }

  const approved = Number(row.approved_pence || 0);
  const paid = Number(row.paid_pence || 0);
  const delta = data.type === "REVERSAL" ? -remainingOnPayment : Math.round(Number(data.amountPence));

  if (!Number.isFinite(delta) || delta === 0) {
    throw new UserError("Enter the correction.", { amount: "Enter the correction" });
  }
  if (paid + delta < 0) {
    throw new UserError(
      `That would take the amount paid below zero. ${formatMoney(paid)} is recorded as paid.`,
      { amount: `At most ${formatMoney(paid)} can be taken off` }
    );
  }
  if (paid + delta > approved) {
    throw new UserError(
      `That would take the amount paid above the ${formatMoney(approved)} approved.`,
      { amount: `At most ${formatMoney(approved - paid)} can be added` }
    );
  }
  if (delta < 0 && -delta > remainingOnPayment) {
    throw new UserError(
      `Only ${formatMoney(remainingOnPayment)} of that payment is left to reverse.`,
      { amount: `${formatMoney(remainingOnPayment)} left on that payment` }
    );
  }

  const existing = await first(env, `SELECT id FROM vp_payments WHERE idempotency_key = ?`, data.idempotencyKey);
  if (existing) {
    return {
      alreadyRecorded: true,
      request: requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays }),
      payments: await listPayments(env, row.id)
    };
  }

  const correctionId = uuid();
  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const effectiveDate = data.effectiveDate || dateInZone();
  const guardRef = { requestId: row.id, opId };
  const reason = clean(data.reason, 2000);

  try {
    await runBatch(env, [
      guarded(
        env.DB.prepare(
          `INSERT INTO vp_payments
             (id, request_id, kind, amount_pence, currency_code, payment_date, method,
              original_payment_id, reason, recorded_by, recorded_at, idempotency_key)
           SELECT ?1, r.id, ?2, ?3, r.currency_code, ?4, ?5, ?6, ?7, ?8, ?9, ?10
             FROM vp_requests r
            -- On the version, not last_op_id: this runs before the update
            -- below stamps it. Both carry the same money conditions.
            WHERE r.id = ?11 AND r.version = ?12
              AND r.paid_pence + ?3 >= 0
              AND r.paid_pence + ?3 <= r.approved_pence
              -- and never more than is left of the payment being corrected
              AND ((SELECT amount_pence FROM vp_payments WHERE id = ?6)
                   + COALESCE((SELECT SUM(amount_pence) FROM vp_payments WHERE original_payment_id = ?6), 0)
                   + ?3) >= 0`
        ).bind(
          correctionId, data.type, delta, effectiveDate, original.method,
          original.id, reason, admin.name, at, data.idempotencyKey,
          row.id, version
        ),
        "Someone else has just corrected this payment. Please reload and check the figures."
      ),
      guarded(
        env.DB.prepare(
          `UPDATE vp_requests
              SET last_op_id = ?5,
                  paid_pence = paid_pence + ?1,
                  status = CASE WHEN paid_pence + ?1 >= approved_pence THEN 'PAID'
                                WHEN paid_pence + ?1 > 0            THEN 'PARTIALLY_PAID'
                                ELSE 'APPROVED' END,
                  paid_at = CASE WHEN paid_pence + ?1 >= approved_pence THEN COALESCE(paid_at, ?2) ELSE NULL END,
                  version = version + 1,
                  updated_at = ?2
            WHERE id = ?3 AND version = ?4
              AND paid_pence + ?1 >= 0
              AND paid_pence + ?1 <= approved_pence`
        ).bind(delta, at, row.id, version, opId),
        "Someone else has just corrected this payment. Please reload and check the figures."
      ),
      ledgerStatement(env, {
        type: data.type, requestId: row.id, opId, paymentId: correctionId,
        amountPence: delta, effectiveDate, actorName: admin.name, note: reason
      }),
      env.DB.prepare(
        `INSERT INTO vp_status_history
           (id, request_id, from_status, to_status, actor_kind, actor_name, reason, created_at, effective_date)
         SELECT ?, r.id, ?, r.status, 'admin', ?, ?, ?, ?
           FROM vp_requests r
          WHERE r.id = ? AND r.last_op_id = ?`
      ).bind(
        uuid(), row.status, admin.name,
        `${data.type === "REVERSAL" ? "Reversed" : "Adjusted by"} ${formatMoney(Math.abs(delta))}: ${reason}`,
        at, effectiveDate, row.id, opId
      ),
      auditStatement(env, {
        actor: { kind: "admin", name: admin.name, request },
        action: data.type === "REVERSAL" ? "payment.reversed" : "payment.adjusted",
        entityType: "payment", entityId: correctionId, reference: row.reference,
        summary: `${admin.name} ${data.type === "REVERSAL" ? "reversed" : "adjusted"} a payment on ${row.reference} by ${formatMoney(delta)}`,
        before: {
          originalPaymentId: original.id,
          originalAmountPence: Number(original.amount_pence),
          paidPence: paid
        },
        after: { amountPence: delta, reason, effectiveDate },
        onlyIf: guardRef
      }),
      queueStatement(env, {
        template: "requestor_correction", eventKey: `correction:${correctionId}`, requestId: row.id,
        to: row.email, toName: `${row.first_name} ${row.last_name}`.trim(), onlyIf: guardRef,
        payload: {
          ...emailPayload(row, base), kind: data.type, amountPence: delta,
          reason, paidPence: paid + delta,
          outstandingPence: Math.max(0, approved - paid - delta)
        }
      })
    ]);
  } catch (err) {
    if (isUniqueViolation(err) && /idempotency_key/i.test(err.message)) {
      return {
        alreadyRecorded: true,
        request: requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays }),
        payments: await listPayments(env, row.id)
      };
    }
    throw err;
  }

  return {
    alreadyRecorded: false,
    request: requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays }),
    payments: await listPayments(env, row.id)
  };
}

/** Every payment line on a request, with what is left of each after corrections. */
export async function listPayments(env, requestId) {
  const rows = await all(
    env,
    `SELECT p.*,
            COALESCE((SELECT SUM(c.amount_pence) FROM vp_payments c WHERE c.original_payment_id = p.id), 0) AS corrected_pence
       FROM vp_payments p
      WHERE p.request_id = ?
      ORDER BY p.recorded_at`,
    requestId
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    amountPence: Number(r.amount_pence),
    correctedPence: Number(r.corrected_pence),
    remainingPence: r.kind === "PAYMENT" ? Number(r.amount_pence) + Number(r.corrected_pence) : null,
    paymentDate: r.payment_date,
    method: r.method,
    methodLabel: PAYMENT_METHOD_LABELS[r.method] || "",
    transactionReference: r.transaction_reference || "",
    originalPaymentId: r.original_payment_id,
    reason: r.reason || "",
    comments: r.comments || "",
    recordedBy: r.recorded_by,
    recordedAt: r.recorded_at
  }));
}

/** The payments register: every payment across all requests, for reconciliation. */
export async function listAllPayments(env, { from = "", to = "", branchId = "", method = "", query = "", limit = 500 } = {}) {
  const where = [];
  const binds = [];
  if (from) {
    where.push("p.payment_date >= ?");
    binds.push(from);
  }
  if (to) {
    where.push("p.payment_date <= ?");
    binds.push(to);
  }
  if (branchId) {
    where.push("r.branch_id = ?");
    binds.push(branchId);
  }
  if (method) {
    where.push("p.method = ?");
    binds.push(method);
  }
  if (String(query).trim()) {
    const like = likePattern(String(query).trim());
    where.push(`(p.transaction_reference LIKE ? ESCAPE '\\' OR r.reference LIKE ? ESCAPE '\\' OR v.name LIKE ? ESCAPE '\\')`);
    binds.push(like, like, like);
  }
  const rows = await all(
    env,
    `SELECT p.id, p.kind, p.amount_pence, p.payment_date, p.method, p.transaction_reference,
            p.reason, p.recorded_by, p.recorded_at,
            r.id AS request_id, r.reference, r.invoice_number,
            v.name AS venue_name, b.name AS branch_name
       FROM vp_payments p
       JOIN vp_requests r ON r.id = p.request_id
       LEFT JOIN vp_venues v   ON v.id = r.venue_id
       LEFT JOIN vp_branches b ON b.id = r.branch_id
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY p.payment_date DESC, p.recorded_at DESC
       LIMIT ?`,
    ...binds, limit
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    amountPence: Number(r.amount_pence),
    paymentDate: r.payment_date,
    method: r.method,
    methodLabel: PAYMENT_METHOD_LABELS[r.method] || "",
    transactionReference: r.transaction_reference || "",
    reason: r.reason || "",
    recordedBy: r.recorded_by,
    recordedAt: r.recorded_at,
    requestId: r.request_id,
    reference: r.reference,
    invoiceNumber: r.invoice_number || "",
    venueName: r.venue_name || "",
    branchName: r.branch_name || ""
  }));
}
