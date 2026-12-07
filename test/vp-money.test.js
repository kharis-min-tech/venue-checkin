/**
 * The money rules, and what happens when two people act at the same moment.
 *
 * This is the suite that matters most. D1 has no row locks and no
 * BEGIN/COMMIT, so every rule about money is enforced by a condition inside a
 * single env.DB.batch(). These tests fire the real service functions
 * concurrently against a real D1 and check that the losing writer left
 * NOTHING behind — not a payment, not a ledger line, not an email.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import {
  resetDatabase, seedOrg, seedDraft, submissionData, ctx, admin, countOf, ledgerTotal
} from "./helpers.js";
import { submitRequest, approveRequest, getRequestById, cancelRequest, sendToOffice } from "../src/vp/requests.js";
import { recordPayment, recordCorrection } from "../src/vp/payments.js";
import { uuid } from "../src/vp/db.js";

let org;

beforeEach(async () => {
  await resetDatabase();
  org = await seedOrg();
});

/**
 * Submit, approve, then hand to the church office — the starting point for
 * the payment tests.
 *
 * The handover is not decoration here: vp_payments_require_handover refuses a
 * payment against a request the venues team is still holding, so without this
 * step every payment below would be rejected by the database.
 */
async function approvedRequest({ requested = 40000, approved = 40000, total = 100000, handOver = true } = {}) {
  const draft = await seedDraft();
  const data = submissionData(org, draft, { amountRequestedPence: requested, invoiceTotalPence: total });
  await submitRequest(env, data, ctx({ ownerKey: draft.ownerKey, accessToken: draft.accessToken }));
  let row = await getRequestById(env, draft.id);
  await approveRequest(env, row, { approvedPence: approved }, admin(), ctx());
  if (handOver) {
    row = await getRequestById(env, draft.id);
    await sendToOffice(env, row, "", admin(), ctx());
  }
  row = await getRequestById(env, draft.id);
  return { row, draft };
}

describe("the money ladder", () => {
  it("records a submission as requested money, and nothing more", async () => {
    const draft = await seedDraft();
    const data = submissionData(org, draft);
    const result = await submitRequest(env, data, ctx({ ownerKey: draft.ownerKey, accessToken: draft.accessToken }));

    expect(result.request.reference).toMatch(/^VPR-\d{4}-\d{5}$/);
    expect(result.request.status).toBe("SUBMITTED");
    expect(result.request.requestedPence).toBe(40000);
    expect(result.request.invoiceTotalPence).toBe(100000);
    expect(result.request.approvedPence).toBeNull();
    expect(result.request.paidPence).toBe(0);
    expect(await ledgerTotal("REQUESTED")).toBe(40000);
    expect(await ledgerTotal("APPROVED")).toBe(0);
  });

  it("refuses to approve more than was requested", async () => {
    const draft = await seedDraft();
    await submitRequest(env, submissionData(org, draft), ctx({ ownerKey: draft.ownerKey, accessToken: draft.accessToken }));
    const row = await getRequestById(env, draft.id);

    await expect(approveRequest(env, row, { approvedPence: 50000 }, admin(), ctx()))
      .rejects.toThrow(/can't approve more than/i);

    expect((await getRequestById(env, draft.id)).status).toBe("SUBMITTED");
    expect(await ledgerTotal("APPROVED")).toBe(0);
  });

  it("moves money out of the pipeline and into commitments on approval", async () => {
    const { row } = await approvedRequest({ requested: 40000, approved: 30000 });

    expect(row.status).toBe("APPROVED");
    expect(Number(row.approved_pence)).toBe(30000);
    // Requested 40000 in, then 40000 back out again: the pipeline is empty.
    expect(await ledgerTotal("REQUESTED")).toBe(40000);
    expect(await ledgerTotal("REQUEST_WITHDRAWN")).toBe(-40000);
    expect(await ledgerTotal("APPROVED")).toBe(30000);
  });

  it("refuses to pay more than was approved", async () => {
    const { row } = await approvedRequest({ approved: 30000 });

    await expect(
      recordPayment(
        env, row,
        { amountPence: 40000, paymentDate: "2026-03-02", method: "BANK_TRANSFER", transactionReference: "TX1", idempotencyKey: uuid() },
        admin(), ctx()
      )
    ).rejects.toThrow(/Only £300\.00 is left to pay/);

    expect(await countOf(`SELECT COUNT(*) AS v FROM vp_payments`)).toBe(0);
    expect(await ledgerTotal("PAYMENT")).toBe(0);
  });

  it("goes partially paid, then paid, and never past the approved amount", async () => {
    const { row } = await approvedRequest({ approved: 30000 });

    const first = await recordPayment(
      env, row,
      { amountPence: 10000, paymentDate: "2026-03-02", method: "BANK_TRANSFER", transactionReference: "TX-A", idempotencyKey: uuid() },
      admin(), ctx()
    );
    expect(first.request.status).toBe("PARTIALLY_PAID");
    expect(first.request.paidPence).toBe(10000);
    expect(first.request.outstandingPence).toBe(20000);

    const second = await recordPayment(
      env, await getRequestById(env, row.id),
      { amountPence: 20000, paymentDate: "2026-03-09", method: "BANK_TRANSFER", transactionReference: "TX-B", idempotencyKey: uuid() },
      admin(), ctx()
    );
    expect(second.request.status).toBe("PAID");
    expect(second.request.paidPence).toBe(30000);
    expect(second.request.outstandingPence).toBe(0);

    await expect(
      recordPayment(
        env, await getRequestById(env, row.id),
        { amountPence: 100, paymentDate: "2026-03-10", method: "BANK_TRANSFER", transactionReference: "TX-C", idempotencyKey: uuid() },
        admin(), ctx()
      )
    ).rejects.toThrow(/already been paid in full/i);

    expect(await ledgerTotal("PAYMENT")).toBe(30000);
  });

  it("keeps a request within its invoice across several requests", async () => {
    const a = await seedDraft();
    await submitRequest(
      env, submissionData(org, a, { amountRequestedPence: 70000, invoiceTotalPence: 100000 }),
      ctx({ ownerKey: a.ownerKey, accessToken: a.accessToken })
    );

    // A second request against the same invoice: 70000 + 40000 > 100000.
    const b = await seedDraft();
    await expect(
      submitRequest(
        env, submissionData(org, b, { amountRequestedPence: 40000, invoiceTotalPence: 100000 }),
        ctx({ ownerKey: b.ownerKey, accessToken: b.accessToken, confirmDuplicate: true })
      )
    ).rejects.toThrow(/only £300\.00 is left to ask for/i);

    // …but the remaining £300 is fine.
    const c = await seedDraft();
    const ok = await submitRequest(
      env, submissionData(org, c, { amountRequestedPence: 30000, invoiceTotalPence: 100000 }),
      ctx({ ownerKey: c.ownerKey, accessToken: c.accessToken, confirmDuplicate: true })
    );
    expect(ok.request.requestedPence).toBe(30000);
    expect(await countOf(`SELECT COUNT(*) AS v FROM vp_invoices`)).toBe(1);
  });
});

describe("two people at once", () => {
  it("never lets simultaneous payments overpay, and the loser writes nothing", async () => {
    const { row } = await approvedRequest({ approved: 30000 });

    // Both read the same state, then both try to pay £200. Only one can.
    const attempt = (ref) =>
      recordPayment(
        env, row,
        { amountPence: 20000, paymentDate: "2026-03-02", method: "BANK_TRANSFER", transactionReference: ref, idempotencyKey: uuid() },
        admin(), ctx()
      );
    const results = await Promise.allSettled([attempt("TX-ONE"), attempt("TX-TWO")]);

    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].reason.message).toMatch(/someone else has just recorded a payment/i);

    const after = await getRequestById(env, row.id);
    expect(Number(after.paid_pence)).toBe(20000);
    expect(after.status).toBe("PARTIALLY_PAID");

    // The loser left no trace anywhere.
    expect(await countOf(`SELECT COUNT(*) AS v FROM vp_payments`)).toBe(1);
    expect(await ledgerTotal("PAYMENT")).toBe(20000);
    expect(await countOf(`SELECT COUNT(*) AS v FROM vp_outbox WHERE template LIKE 'requestor_pa%'`)).toBe(1);
    expect(await countOf(`SELECT COUNT(*) AS v FROM vp_audit_log WHERE action = 'payment.recorded'`)).toBe(1);
  });

  it("never lets simultaneous submissions exceed the invoice", async () => {
    // Two requests for £600 each against a £1,000 invoice. Only one fits.
    const a = await seedDraft();
    const b = await seedDraft();
    const attempt = (draft) =>
      submitRequest(
        env, submissionData(org, draft, { amountRequestedPence: 60000, invoiceTotalPence: 100000 }),
        ctx({ ownerKey: draft.ownerKey, accessToken: draft.accessToken, confirmDuplicate: true })
      );

    const results = await Promise.allSettled([attempt(a), attempt(b)]);
    const won = results.filter((r) => r.status === "fulfilled");
    expect(won).toHaveLength(1);

    expect(await countOf(`SELECT COUNT(*) AS v FROM vp_requests WHERE status = 'SUBMITTED'`)).toBe(1);
    expect(await ledgerTotal("REQUESTED")).toBe(60000);
    // The loser is still a draft, with no reference burnt onto it.
    const loserId = won[0].value.request.id === a.id ? b.id : a.id;
    const loser = await getRequestById(env, loserId);
    expect(loser.status).toBe("DRAFT");
    expect(loser.reference).toBeNull();
  });

  it("gives simultaneous submissions different references", async () => {
    const drafts = await Promise.all([seedDraft(), seedDraft(), seedDraft()]);
    const results = await Promise.allSettled(
      drafts.map((draft, i) =>
        submitRequest(
          env,
          submissionData(org, draft, { invoiceNumber: `INV-200${i}`, amountRequestedPence: 10000 }),
          ctx({ ownerKey: draft.ownerKey, accessToken: draft.accessToken, confirmDuplicate: true })
        )
      )
    );
    const refs = results.filter((r) => r.status === "fulfilled").map((r) => r.value.request.reference);
    expect(refs).toHaveLength(3);
    expect(new Set(refs).size).toBe(3);
  });

  it("treats a double-tapped payment button as one payment", async () => {
    const { row } = await approvedRequest({ approved: 30000 });
    const key = uuid();
    const data = { amountPence: 10000, paymentDate: "2026-03-02", method: "BANK_TRANSFER", transactionReference: "TX-IDEM", idempotencyKey: key };

    const one = await recordPayment(env, row, data, admin(), ctx());
    const two = await recordPayment(env, await getRequestById(env, row.id), data, admin(), ctx());

    expect(one.alreadyRecorded).toBe(false);
    expect(two.alreadyRecorded).toBe(true);
    expect(await countOf(`SELECT COUNT(*) AS v FROM vp_payments`)).toBe(1);
    expect(Number((await getRequestById(env, row.id)).paid_pence)).toBe(10000);
  });
});

describe("corrections never overwrite the original", () => {
  it("reverses a payment with a new row, keeping the first", async () => {
    const { row } = await approvedRequest({ approved: 30000 });
    const paid = await recordPayment(
      env, row,
      { amountPence: 20000, paymentDate: "2026-03-02", method: "BANK_TRANSFER", transactionReference: "TX-R", idempotencyKey: uuid() },
      admin(), ctx()
    );
    const paymentId = paid.payments[0].id;

    const corrected = await recordCorrection(
      env, await getRequestById(env, row.id),
      { type: "REVERSAL", originalPaymentId: paymentId, reason: "Paid the wrong venue", effectiveDate: "2026-03-03", idempotencyKey: uuid() },
      admin(), ctx()
    );

    expect(corrected.request.paidPence).toBe(0);
    expect(corrected.request.status).toBe("APPROVED");
    expect(corrected.payments).toHaveLength(2);
    // The original is untouched and still says £200.
    const original = corrected.payments.find((p) => p.id === paymentId);
    expect(original.amountPence).toBe(20000);
    expect(original.remainingPence).toBe(0);
    expect(await ledgerTotal("PAYMENT")).toBe(20000);
    expect(await ledgerTotal("REVERSAL")).toBe(-20000);
  });

  it("refuses to reverse the same payment twice", async () => {
    const { row } = await approvedRequest({ approved: 30000 });
    const paid = await recordPayment(
      env, row,
      { amountPence: 20000, paymentDate: "2026-03-02", method: "BANK_TRANSFER", transactionReference: "TX-R2", idempotencyKey: uuid() },
      admin(), ctx()
    );
    const paymentId = paid.payments[0].id;
    const reversal = { type: "REVERSAL", originalPaymentId: paymentId, reason: "Wrong venue entirely", effectiveDate: "2026-03-03" };

    await recordCorrection(env, await getRequestById(env, row.id), { ...reversal, idempotencyKey: uuid() }, admin(), ctx());
    await expect(
      recordCorrection(env, await getRequestById(env, row.id), { ...reversal, idempotencyKey: uuid() }, admin(), ctx())
    ).rejects.toThrow(/already been reversed in full/i);

    expect(await countOf(`SELECT COUNT(*) AS v FROM vp_payments WHERE kind = 'REVERSAL'`)).toBe(1);
  });

  it("refuses an adjustment that would take paid above approved or below zero", async () => {
    const { row } = await approvedRequest({ approved: 30000 });
    const paid = await recordPayment(
      env, row,
      { amountPence: 20000, paymentDate: "2026-03-02", method: "BANK_TRANSFER", transactionReference: "TX-ADJ", idempotencyKey: uuid() },
      admin(), ctx()
    );
    const paymentId = paid.payments[0].id;
    const base = { type: "ADJUSTMENT", originalPaymentId: paymentId, reason: "Keyed the wrong figure", effectiveDate: "2026-03-03" };

    await expect(
      recordCorrection(env, await getRequestById(env, row.id), { ...base, amountPence: 20000, idempotencyKey: uuid() }, admin(), ctx())
    ).rejects.toThrow(/above the £300\.00 approved/i);

    await expect(
      recordCorrection(env, await getRequestById(env, row.id), { ...base, amountPence: -30000, idempotencyKey: uuid() }, admin(), ctx())
    ).rejects.toThrow(/below zero/i);

    // A legitimate one works, and the running total follows it.
    const ok = await recordCorrection(
      env, await getRequestById(env, row.id), { ...base, amountPence: -5000, idempotencyKey: uuid() }, admin(), ctx()
    );
    expect(ok.request.paidPence).toBe(15000);
    expect(await ledgerTotal("ADJUSTMENT")).toBe(-5000);
  });
});

describe("cancelling gives back what wasn't spent", () => {
  it("releases the unpaid part of an approved commitment", async () => {
    const { row } = await approvedRequest({ approved: 30000 });
    await recordPayment(
      env, row,
      { amountPence: 10000, paymentDate: "2026-03-02", method: "BANK_TRANSFER", transactionReference: "TX-CAN", idempotencyKey: uuid() },
      admin(), ctx()
    );

    const after = await cancelRequest(
      env, await getRequestById(env, row.id), "The booking fell through",
      ctx({ admin: admin(), actorName: "Finance Admin" })
    );

    expect(after.status).toBe("CANCELLED");
    expect(await ledgerTotal("COMMITMENT_CANCELLED")).toBe(-20000);
    // Outstanding = approvals - cancellations - cash = 30000 - 20000 - 10000 = 0
    const outstanding =
      (await ledgerTotal("APPROVED")) +
      (await ledgerTotal("COMMITMENT_CANCELLED")) -
      ((await ledgerTotal("PAYMENT")) + (await ledgerTotal("REVERSAL")) + (await ledgerTotal("ADJUSTMENT")));
    expect(outstanding).toBe(0);
  });

  it("takes a pending request back out of the pipeline", async () => {
    const draft = await seedDraft();
    await submitRequest(env, submissionData(org, draft), ctx({ ownerKey: draft.ownerKey, accessToken: draft.accessToken }));

    await cancelRequest(
      env, await getRequestById(env, draft.id), "Submitted by mistake",
      ctx({ admin: admin(), actorName: "Finance Admin" })
    );

    expect(await ledgerTotal("REQUESTED")).toBe(40000);
    expect(await ledgerTotal("REQUEST_WITHDRAWN")).toBe(-40000);
    expect(await ledgerTotal("COMMITMENT_CANCELLED")).toBe(0);
  });
});
