/**
 * Payment requests — the heart of the feature. Ported from the reference's
 * src/lib/services/requests.ts.
 *
 * How the money rules survive without transactions
 * ------------------------------------------------
 * The reference opens a Postgres transaction, SELECT … FOR UPDATE's the rows
 * it cares about, decides, then writes. D1 offers neither. What it does offer
 * is env.DB.batch(), which runs its statements in one implicit transaction —
 * but a batch cannot branch, and throwing from JavaScript afterwards does NOT
 * roll it back.
 *
 * So every change here is one batch shaped like this:
 *
 *   1. ONE decisive statement whose WHERE clause states the whole
 *      precondition — the expected status, the expected `version`, and the
 *      money rule ("every live request against this invoice still fits inside
 *      its total"). It also bumps `version`.
 *   2. Every dependent statement — ledger entry, status history, audit entry,
 *      queued email — conditioned on `version` now being the NEW value. That
 *      is true only if statement 1 applied, because only a writer that read
 *      the old version can produce the new one.
 *
 * A writer that loses a race therefore writes nothing at all, and runBatch
 * turns that into a friendly "someone else just…" message by checking
 * meta.changes. The CHECK constraints and triggers in src/vp/ddl.js are the
 * backstop: if a guard here were ever wrong, the batch aborts rather than
 * recording money that doesn't add up.
 */
import { clean, nowISO } from "../util.js";
import { Params, all, first, fromJson, guarded, runBatch, toJson, uuid } from "./db.js";
import { auditStatement } from "./audit.js";
import { queueStatement } from "./outbox.js";
import { assertOwnedDocuments, attachStatements, listRequestDocuments } from "./documents.js";
import { invoiceColumn, invoiceCommitments, invoiceUpsertStatement, requestedGuard } from "./invoices.js";
import { findDuplicates } from "./duplicates.js";
import { nextReference } from "./references.js";
import { newAccessToken } from "./tokens.js";
import { adminUrl, trackUrl } from "./links.js";
import { venueView } from "./venues.js";
import { dateInZone, dueIndicator, isDateString, today } from "./dates.js";
import { formatMoney } from "./money.js";
import { likePattern, normalizeInvoiceNumber } from "./normalize.js";
import {
  APPROVED_STATUSES, REQUESTOR_CANCELLABLE, REQUESTOR_EDITABLE, STAGE_LABELS,
  TransitionError, assertTransition, canReturnToVenues, canSendToOffice, stageOf
} from "./workflow.js";
import {
  DOCUMENT_KIND_LABELS, FREQUENCY_LABELS, PAYMENT_METHOD_LABELS,
  PAYMENT_TYPE_LABELS, PURPOSE_LABELS, REQUEST_STATUS_LABELS, STATUS_TONE
} from "./labels.js";
import { DuplicateWarning, NotFoundError, UserError } from "./errors.js";
import { blocksSelfApproval } from "./auth.js";
import { officeEmail, venuesEmail } from "./settings.js";

const SELECT_REQUEST = `
  SELECT r.*,
         v.name AS venue_name, v.town_city AS venue_town, v.postcode AS venue_postcode,
         v.status AS venue_status, v.merged_into_id AS venue_merged_into,
         b.name AS branch_name, d.name AS department_name,
         i.invoice_number AS invoice_ref, i.total_pence AS invoice_row_total
    FROM vp_requests r
    LEFT JOIN vp_venues v      ON v.id = r.venue_id
    LEFT JOIN vp_branches b    ON b.id = r.branch_id
    LEFT JOIN vp_departments d ON d.id = r.department_id
    LEFT JOIN vp_invoices i    ON i.id = r.invoice_id`;

// ───────────────────────────── Reading ─────────────────────────────

export function requestView(row, { dueSoonDays = 7, on = today() } = {}) {
  if (!row) return null;
  const requested = row.requested_pence === null ? null : Number(row.requested_pence);
  const approved = row.approved_pence === null ? null : Number(row.approved_pence);
  const paid = Number(row.paid_pence || 0);
  return {
    id: row.id,
    reference: row.reference,
    status: row.status,
    statusLabel: REQUEST_STATUS_LABELS[row.status] || row.status,
    // Which team is holding it. Derived, never stored twice — see stageOf.
    stage: stageOf(row),
    stageLabel: STAGE_LABELS[stageOf(row)],
    sentToOfficeAt: row.sent_to_office_at || null,
    sentToOfficeBy: row.sent_to_office_by || "",
    returnedAt: row.returned_at || null,
    returnedBy: row.returned_by || "",
    returnedReason: row.returned_reason || "",
    canSendToOffice: canSendToOffice(row),
    canReturnToVenues: canReturnToVenues(row),
    statusTone: STATUS_TONE[row.status] || "draft",
    requestor: {
      firstName: row.first_name,
      lastName: row.last_name,
      name: `${row.first_name} ${row.last_name}`.trim(),
      email: row.email,
      phone: row.phone || ""
    },
    branchId: row.branch_id,
    branchName: row.branch_name || "",
    departmentId: row.department_id,
    departmentName: row.department_name || "",
    venueId: row.venue_id,
    venueName: row.venue_name || (fromJson(row.venue_snapshot) || {}).name || "",
    venueTown: row.venue_town || "",
    venuePostcode: row.venue_postcode || "",
    venueSnapshot: fromJson(row.venue_snapshot),
    venueMerged: !!row.venue_merged_into,
    purpose: row.purpose,
    purposeLabel: row.purpose === "OTHER" ? (row.purpose_other || "Other") : (PURPOSE_LABELS[row.purpose] || ""),
    purposeOther: row.purpose_other || "",
    eventName: row.event_name || "",
    bookingStartDate: row.booking_start_date,
    bookingEndDate: row.booking_end_date,
    frequency: row.frequency,
    frequencyLabel: row.frequency === "OTHER" ? (row.frequency_other || "Other") : (FREQUENCY_LABELS[row.frequency] || ""),
    frequencyOther: row.frequency_other || "",
    additionalInfo: row.additional_info || "",
    invoiceId: row.invoice_id,
    invoiceNumber: row.invoice_number || "",
    invoiceDate: row.invoice_date,
    dueDate: row.due_date,
    currencyCode: row.currency_code,
    invoiceTotalPence: row.invoice_total_pence === null ? null : Number(row.invoice_total_pence),
    requestedPence: requested,
    approvedPence: approved,
    paidPence: paid,
    outstandingPence: approved === null ? null : Math.max(0, approved - paid),
    paymentType: row.payment_type,
    paymentTypeLabel: PAYMENT_TYPE_LABELS[row.payment_type] || "",
    paymentInstructions: row.payment_instructions || "",
    additionalComments: row.additional_comments || "",
    duplicateState: row.duplicate_state,
    duplicateReasons: fromJson(row.duplicate_reasons, []),
    duplicateClearedBy: row.duplicate_cleared_by,
    duplicateClearReason: row.duplicate_clear_reason,
    declarationAt: row.declaration_at,
    submittedAt: row.submitted_at,
    approvedAt: row.approved_at,
    approvedBy: row.approved_by,
    rejectionReason: row.rejection_reason,
    cancellationReason: row.cancellation_reason,
    paidAt: row.paid_at,
    dueIndicator: dueIndicator(row.status, row.due_date, dueSoonDays, on),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export const getRequestById = (env, id) => first(env, `${SELECT_REQUEST} WHERE r.id = ?`, id);
export const getRequestByToken = (env, token) => first(env, `${SELECT_REQUEST} WHERE r.access_token = ?`, token);
export const getRequestByReference = (env, reference) =>
  first(env, `${SELECT_REQUEST} WHERE r.reference = ?`, String(reference || "").toUpperCase());

export async function getBookingDates(env, requestId) {
  const rows = await all(env, `SELECT date FROM vp_booking_dates WHERE request_id = ? ORDER BY date`, requestId);
  return rows.map((r) => r.date);
}

export async function getComments(env, requestId, { internal = false } = {}) {
  return all(
    env,
    `SELECT id, author_kind, author_name, kind, visibility, body, created_at
       FROM vp_request_comments
      WHERE request_id = ? ${internal ? "" : "AND visibility = 'REQUESTOR'"}
      ORDER BY created_at`,
    requestId
  );
}

export async function getStatusHistory(env, requestId) {
  return all(
    env,
    `SELECT from_status, to_status, actor_kind, actor_name, reason, created_at, effective_date
       FROM vp_status_history WHERE request_id = ? ORDER BY created_at`,
    requestId
  );
}

export async function getPayments(env, requestId) {
  return all(
    env,
    `SELECT id, kind, amount_pence, payment_date, method, transaction_reference,
            original_payment_id, reason, comments, recorded_by, recorded_at
       FROM vp_payments WHERE request_id = ? ORDER BY recorded_at`,
    requestId
  );
}

// ───────────────────────────── Statement builders ─────────────────────────────

/**
 * A ledger entry, conditioned on the decisive statement having applied.
 * Branch, venue and invoice are read from the request row itself, so a ledger
 * line can never disagree with the request it came from.
 */
export function ledgerStatement(env, {
  type, requestId, opId, amountPence, effectiveDate, actorName, note = null, paymentId = null
}) {
  return env.DB.prepare(
    `INSERT INTO vp_ledger
       (id, type, request_id, invoice_id, branch_id, venue_id, payment_id,
        currency_code, amount_pence, effective_date, occurred_at, actor_name, note)
     SELECT ?, ?, r.id, r.invoice_id, r.branch_id, r.venue_id, ?, r.currency_code, ?, ?, ?, ?, ?
       FROM vp_requests r
      WHERE r.id = ? AND r.last_op_id = ?`
  ).bind(uuid(), type, paymentId, amountPence, effectiveDate, nowISO(), actorName, note, requestId, opId);
}

export function historyStatement(env, {
  requestId, opId, from, to, actorKind, actorName, reason = null, effectiveDate = today()
}) {
  return env.DB.prepare(
    `INSERT INTO vp_status_history
       (id, request_id, from_status, to_status, actor_kind, actor_name, reason, created_at, effective_date)
     SELECT ?, r.id, ?, ?, ?, ?, ?, ?, ?
       FROM vp_requests r
      WHERE r.id = ? AND r.last_op_id = ?`
  ).bind(uuid(), from, to, actorKind, actorName, reason, nowISO(), effectiveDate, requestId, opId);
}

export function commentStatement(env, { requestId, opId, authorKind, authorName, kind, visibility, body }) {
  return env.DB.prepare(
    `INSERT INTO vp_request_comments
       (id, request_id, author_kind, author_name, kind, visibility, body, created_at)
     SELECT ?, r.id, ?, ?, ?, ?, ?, ?
       FROM vp_requests r
      WHERE r.id = ? AND r.last_op_id = ?`
  ).bind(uuid(), authorKind, authorName, kind, visibility, body, nowISO(), requestId, opId);
}

/** The values every email template reads. */
export function emailPayload(row, base, extra = {}) {
  const view = requestView(row);
  return {
    reference: view.reference,
    firstName: view.requestor.firstName,
    requestorName: view.requestor.name,
    requestorEmail: view.requestor.email,
    branchName: view.branchName,
    departmentName: view.departmentName,
    venueName: view.venueName,
    eventName: view.eventName,
    invoiceNumber: view.invoiceNumber,
    invoiceTotalPence: view.invoiceTotalPence,
    requestedPence: view.requestedPence,
    approvedPence: view.approvedPence,
    paidPence: view.paidPence,
    dueDate: view.dueDate,
    status: view.status,
    trackUrl: trackUrl(base, row.access_token),
    adminUrl: adminUrl(base, view.reference),
    ...extra
  };
}

// ───────────────────────────── Drafts ─────────────────────────────

/**
 * Start a draft and hand back its private link. The form calls this once, as
 * soon as there is anything worth keeping, so a part-filled form survives a
 * closed tab — and so the person has their tracking link before they submit.
 */
export async function createDraft(env) {
  const id = uuid();
  const token = newAccessToken();
  const at = nowISO();
  await env.DB.prepare(
    `INSERT INTO vp_requests (id, access_token, status, created_at, updated_at) VALUES (?, ?, 'DRAFT', ?, ?)`
  ).bind(id, token, at, at).run();
  return { id, accessToken: token };
}

const enumOrNull = (value, labels) => (Object.prototype.hasOwnProperty.call(labels, value) ? value : null);
const dateOrNull = (value) => (isDateString(value) ? value : null);
const penceOrNull = (value) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 && n <= 100000000 ? n : null;
};

async function saveBookingDates(env, requestId, dates) {
  const wanted = [...new Set((Array.isArray(dates) ? dates : []).filter(isDateString))].sort().slice(0, 200);
  const statements = [env.DB.prepare(`DELETE FROM vp_booking_dates WHERE request_id = ?`).bind(requestId)];
  for (const date of wanted) {
    statements.push(
      env.DB.prepare(`INSERT INTO vp_booking_dates (id, request_id, date) VALUES (?, ?, ?)`)
        .bind(uuid(), requestId, date)
    );
  }
  await env.DB.batch(statements);
  return wanted;
}

/**
 * Save whatever has been typed so far. Deliberately forgiving: anything that
 * doesn't make sense yet is stored as empty rather than refused, because this
 * runs while someone is still filling the form in. Submission is where the
 * real validation happens — and the two cross-field money CHECKs in the
 * schema are exempt for drafts for exactly this reason.
 */
export async function saveDraft(env, id, token, raw) {
  const at = nowISO();
  const res = await env.DB.prepare(
    `UPDATE vp_requests SET
       first_name = ?, last_name = ?, email = ?, phone = ?,
       branch_id     = (SELECT id FROM vp_branches    WHERE id = ? AND is_active = 1),
       department_id = (SELECT id FROM vp_departments WHERE id = ? AND is_active = 1),
       venue_id      = (SELECT id FROM vp_venues      WHERE id = ? AND status <> 'MERGED'),
       purpose = ?, purpose_other = ?, event_name = ?,
       booking_start_date = ?, booking_end_date = ?, frequency = ?, frequency_other = ?,
       additional_info = ?,
       invoice_number = ?, invoice_date = ?, due_date = ?,
       invoice_total_pence = ?, requested_pence = ?, payment_type = ?,
       payment_instructions = ?, additional_comments = ?,
       version = version + 1, updated_at = ?
     WHERE id = ? AND access_token = ? AND status = 'DRAFT'`
  ).bind(
    clean(raw.firstName, 100), clean(raw.lastName, 100),
    clean(raw.email, 200).toLowerCase(), clean(raw.phone, 40),
    clean(raw.branchId, 40) || null, clean(raw.departmentId, 40) || null, clean(raw.venueId, 40) || null,
    enumOrNull(raw.purpose, PURPOSE_LABELS), clean(raw.purposeOther, 200), clean(raw.eventName, 200),
    dateOrNull(raw.bookingStartDate), dateOrNull(raw.bookingEndDate),
    enumOrNull(raw.frequency, FREQUENCY_LABELS), clean(raw.frequencyOther, 200),
    clean(raw.additionalInfo, 4000),
    clean(raw.invoiceNumber, 80), dateOrNull(raw.invoiceDate), dateOrNull(raw.dueDate),
    penceOrNull(raw.invoiceTotalPence), penceOrNull(raw.requestedPence),
    enumOrNull(raw.paymentType, PAYMENT_TYPE_LABELS),
    clean(raw.paymentInstructions, 2000), clean(raw.additionalComments, 4000),
    at, id, token
  ).run();

  if (!(res.meta.changes > 0)) {
    const row = await first(env, `SELECT status, reference FROM vp_requests WHERE id = ? AND access_token = ?`, id, token);
    if (!row) throw new NotFoundError("That link is no longer valid.");
    throw new UserError(`This request has already been submitted as ${row.reference}, so the draft can't be changed.`);
  }
  await saveBookingDates(env, id, raw.additionalDates);
  return true;
}

// ───────────────────────────── Submission ─────────────────────────────

/**
 * Submit a request.
 *
 * `data` is already validated (src/vp/validate.js). `ctx` carries the
 * settings, the originating Request (for the audit IP and the link origin) and
 * the form's ownerKey, which is what lets this submission claim its own
 * uploads and nobody else's.
 */
export async function submitRequest(env, data, ctx) {
  const { settings, request, ownerKey, base, accessToken, confirmDuplicate = false } = ctx;

  const draft = await first(env, `SELECT * FROM vp_requests WHERE id = ? AND access_token = ?`, data.id, accessToken);
  if (!draft) throw new NotFoundError("That form has expired. Please start again.");
  if (draft.status !== "DRAFT") {
    throw new UserError(`This request has already been submitted as ${draft.reference}.`);
  }

  const venue = await first(env, `SELECT * FROM vp_venues WHERE id = ?`, data.venueId);
  if (!venue) throw new UserError("Please choose a venue.", { venueId: "Choose a venue, or add a new one" });
  if (venue.status === "MERGED") {
    throw new UserError("That venue has been merged into another one. Please choose it again.", {
      venueId: "Please choose the venue again"
    });
  }
  const branch = await first(env, `SELECT id, name FROM vp_branches WHERE id = ? AND is_active = 1`, data.branchId);
  if (!branch) throw new UserError("Please choose your church branch.", { branchId: "Choose your branch" });
  const department = data.departmentId
    ? await first(env, `SELECT id, name FROM vp_departments WHERE id = ? AND is_active = 1`, data.departmentId)
    : null;

  // The uploads must belong to this form — the ownerKey check is what stops a
  // submission attaching someone else's file by guessing its id.
  await assertOwnedDocuments(
    env, ownerKey, [data.invoiceDocumentId, ...(data.supportingDocumentIds || [])], data.id
  );

  // The invoice must fit. Checked here so the message can be specific, and
  // again as a condition on the submit statement, which is what settles a race.
  const commitments = await invoiceCommitments(env, venue.id, data.invoiceNumber, data.id);
  if (commitments.invoice && commitments.invoice.totalPence !== data.invoiceTotalPence) {
    throw new UserError(
      `Invoice ${commitments.invoice.invoiceNumber} is already recorded for this venue with a total of ${formatMoney(commitments.invoice.totalPence)}. Please check the invoice total.`,
      { invoiceTotal: `This invoice is recorded as ${formatMoney(commitments.invoice.totalPence)}` }
    );
  }
  if (commitments.invoice && data.amountRequestedPence > commitments.remainingPence) {
    const left = Math.max(0, commitments.remainingPence);
    throw new UserError(
      `${formatMoney(commitments.requestedPence)} of this invoice has already been requested, so only ${formatMoney(left)} is left to ask for.`,
      { amountRequested: `Only ${formatMoney(left)} of this invoice is left` }
    );
  }

  const bookingDates = await saveBookingDates(env, data.id, [
    data.bookingStartDate, data.bookingEndDate, ...(data.additionalDates || [])
  ]);

  // Duplicate check. The person is shown anything suspicious and has to
  // confirm; finance then has to clear the flag before it can be approved.
  const dup = await findDuplicates(
    env,
    {
      id: data.id, venueId: venue.id, branchId: branch.id,
      invoiceNumber: data.invoiceNumber, requestedPence: data.amountRequestedPence,
      invoiceTotalPence: data.invoiceTotalPence, bookingDates,
      invoiceDocumentId: data.invoiceDocumentId
    },
    settings
  );
  if (dup.hasBlocking && !confirmDuplicate) throw new DuplicateWarning(dup.findings);

  // Claimed before the batch, because a batch can't feed its own RETURNING
  // value to a later statement. A batch that then fails leaves a gap in the
  // numbering, which is harmless: references must be unique, not contiguous.
  const reference = await nextReference(env, Number(dateInZone().slice(0, 4)));
  const at = nowISO();
  const effectiveDate = dateInZone();
  const version = Number(draft.version);
  const opId = uuid();
  const normalizedNumber = normalizeInvoiceNumber(data.invoiceNumber);
  const requestorName = `${data.firstName} ${data.lastName}`.trim();
  const guardRef = { requestId: data.id, opId };

  const p = new Params();
  const submitSql = `
    UPDATE vp_requests SET
      last_op_id            = ${p.add(opId)},
      status                = 'SUBMITTED',
      reference             = ${p.add(reference)},
      first_name            = ${p.add(data.firstName)},
      last_name             = ${p.add(data.lastName)},
      email                 = ${p.add(data.email)},
      phone                 = ${p.add(data.phone || null)},
      branch_id             = ${p.add(branch.id)},
      department_id         = ${p.add(department ? department.id : null)},
      venue_id              = ${p.ref("vpInvVenue", venue.id)},
      venue_snapshot        = ${p.add(toJson(venueView(venue)))},
      purpose               = ${p.add(data.purpose)},
      purpose_other         = ${p.add(data.purposeOther || null)},
      event_name            = ${p.add(data.eventName)},
      booking_start_date    = ${p.add(data.bookingStartDate)},
      booking_end_date      = ${p.add(data.bookingEndDate)},
      frequency             = ${p.add(data.frequency)},
      frequency_other       = ${p.add(data.frequencyOther || null)},
      additional_info       = ${p.add(data.additionalInfo || null)},
      invoice_id            = ${invoiceColumn(p, "id", venue.id, normalizedNumber)},
      invoice_number        = ${p.add(data.invoiceNumber)},
      invoice_date          = ${p.add(data.invoiceDate)},
      due_date              = ${p.add(data.dueDate)},
      invoice_total_pence   = ${invoiceColumn(p, "total_pence", venue.id, normalizedNumber)},
      requested_pence       = ${p.ref("vpRequested", data.amountRequestedPence)},
      payment_type          = ${p.add(data.paymentType)},
      payment_instructions  = ${p.add(data.paymentInstructions || null)},
      additional_comments   = ${p.add(data.additionalComments || null)},
      declaration_at        = ${p.add(at)},
      duplicate_state       = ${p.add(dup.hasBlocking ? "FLAGGED" : "NONE")},
      duplicate_reasons     = ${p.add(dup.findings.length ? toJson(dup.findings) : null)},
      submitted_at          = ${p.add(at)},
      version               = version + 1,
      updated_at            = ${p.add(at)}
    WHERE id = ${p.ref("vpExclude", data.id)}
      AND status = 'DRAFT'
      AND version = ${p.add(version)}
      AND ${requestedGuard(p, {
        requestedPence: data.amountRequestedPence,
        venueId: venue.id,
        normalizedNumber,
        excludeId: data.id
      })}`;

  await runBatch(env, [
    // The invoice row must exist before the statement that points at it. The
    // UPSERT creates it, or returns the existing one untouched.
    invoiceUpsertStatement(env, {
      venueId: venue.id, branchId: branch.id, invoiceNumber: data.invoiceNumber,
      invoiceDate: data.invoiceDate, totalPence: data.invoiceTotalPence
    }),
    guarded(
      env.DB.prepare(submitSql).bind(...p.values),
      `Someone has just submitted another request against invoice ${data.invoiceNumber}, and together they would come to more than the invoice is for. Please reload and check the amount.`
    ),
    ...attachStatements(env, data.id, ownerKey, [data.invoiceDocumentId, ...(data.supportingDocumentIds || [])]),
    historyStatement(env, {
      requestId: data.id, opId, from: "DRAFT", to: "SUBMITTED",
      actorKind: "requestor", actorName: requestorName, effectiveDate
    }),
    // The pipeline entry: money asked for, not yet committed.
    ledgerStatement(env, {
      type: "REQUESTED", requestId: data.id, opId,
      amountPence: data.amountRequestedPence, effectiveDate, actorName: requestorName,
      note: `Requested against invoice ${data.invoiceNumber}`
    }),
    auditStatement(env, {
      actor: { kind: "requestor", email: data.email, request },
      action: "request.submitted", entityType: "payment_request", entityId: data.id,
      reference,
      summary: `${requestorName} submitted ${reference} for ${formatMoney(data.amountRequestedPence)}`,
      after: {
        reference, requestedPence: data.amountRequestedPence,
        venue: venue.name, invoiceNumber: data.invoiceNumber
      },
      onlyIf: guardRef
    }),
    queueStatement(env, {
      template: "requestor_submitted", eventKey: `submitted:${data.id}`, requestId: data.id,
      to: data.email, toName: requestorName, onlyIf: guardRef,
      payload: {
        reference, firstName: data.firstName, venueName: venue.name, eventName: data.eventName,
        invoiceNumber: data.invoiceNumber, invoiceTotalPence: data.invoiceTotalPence,
        requestedPence: data.amountRequestedPence, dueDate: data.dueDate, status: "SUBMITTED",
        trackUrl: trackUrl(base, draft.access_token)
      }
    }),
    settings.financeTeamEmail && settings.notifyFinanceOnSubmit
      ? queueStatement(env, {
          template: "finance_new_request", eventKey: `finance-new:${data.id}`, requestId: data.id,
          to: settings.financeTeamEmail, toName: "Finance team", onlyIf: guardRef,
          payload: {
            reference, requestorName, requestorEmail: data.email,
            branchName: branch.name, departmentName: department ? department.name : "",
            venueName: venue.name, eventName: data.eventName, invoiceNumber: data.invoiceNumber,
            invoiceTotalPence: data.invoiceTotalPence, requestedPence: data.amountRequestedPence,
            dueDate: data.dueDate, status: "SUBMITTED", duplicateCount: dup.blocking.length,
            adminUrl: adminUrl(base, reference)
          }
        })
      : null,
    settings.financeTeamEmail && dup.hasBlocking
      ? queueStatement(env, {
          template: "finance_duplicate_flagged", eventKey: `finance-dup:${data.id}`, requestId: data.id,
          to: settings.financeTeamEmail, toName: "Finance team", onlyIf: guardRef,
          payload: { reference, requestorName, findings: dup.blocking, adminUrl: adminUrl(base, reference) }
        })
      : null
  ]);

  const row = await getRequestById(env, data.id);
  return {
    request: requestView(row, { dueSoonDays: settings.dueSoonDays }),
    accessToken: draft.access_token,
    trackUrl: trackUrl(base, draft.access_token),
    duplicateFindings: dup.findings
  };
}

// ───────────────────────────── Requestor actions ─────────────────────────────

/** Correct details before finance has acted, or when more information is asked for. */
export async function requestorUpdate(env, row, data, ctx) {
  const { settings, request } = ctx;
  if (!REQUESTOR_EDITABLE.includes(row.status)) {
    throw new UserError(
      `This request is ${REQUEST_STATUS_LABELS[row.status].toLowerCase()}, so it can't be changed now. Reply below and the finance team will help.`
    );
  }

  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const next = {
    phone: data.phone ?? row.phone,
    eventName: data.eventName ?? row.event_name,
    additionalInfo: data.additionalInfo ?? row.additional_info,
    paymentInstructions: data.paymentInstructions ?? row.payment_instructions,
    additionalComments: data.additionalComments ?? row.additional_comments
  };

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, phone = ?, event_name = ?, additional_info = ?,
                payment_instructions = ?, additional_comments = ?,
                version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND status IN ('DRAFT','SUBMITTED','INFORMATION_REQUIRED')`
      ).bind(
        opId, next.phone, next.eventName, next.additionalInfo,
        next.paymentInstructions, next.additionalComments, at, row.id, version
      ),
      "This request has just been updated by the finance team. Please reload and try again."
    ),
    auditStatement(env, {
      actor: { kind: "requestor", email: row.email, request },
      action: "request.updated_by_requestor", entityType: "payment_request", entityId: row.id,
      reference: row.reference,
      summary: `${row.first_name} ${row.last_name} updated ${row.reference}`,
      before: { eventName: row.event_name, phone: row.phone },
      after: next,
      onlyIf: { requestId: row.id, opId }
    })
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

/** Answer a request for information, which puts it back in the review queue. */
export async function respondToInformation(env, row, body, ctx) {
  const { settings, request, base } = ctx;
  assertTransition("respond_info", row.status, "UNDER_REVIEW");
  const text = clean(body, 4000);
  if (text.length < 2) throw new UserError("Please write your reply.", { body: "Please write your reply" });

  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const guardRef = { requestId: row.id, opId };
  const requestorName = `${row.first_name} ${row.last_name}`.trim();

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, status = 'UNDER_REVIEW', version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND status = 'INFORMATION_REQUIRED'`
      ).bind(opId, at, row.id, version),
      "This request has just been updated by the finance team. Please reload to see where it is."
    ),
    commentStatement(env, {
      requestId: row.id, opId, authorKind: "requestor", authorName: requestorName,
      kind: "INFO_RESPONSE", visibility: "REQUESTOR", body: text
    }),
    historyStatement(env, {
      requestId: row.id, opId, from: "INFORMATION_REQUIRED", to: "UNDER_REVIEW",
      actorKind: "requestor", actorName: requestorName, reason: text.slice(0, 200)
    }),
    auditStatement(env, {
      actor: { kind: "requestor", email: row.email, request },
      action: "request.info_provided", entityType: "payment_request", entityId: row.id,
      reference: row.reference, summary: `${requestorName} answered the query on ${row.reference}`,
      onlyIf: guardRef
    }),
    settings.financeTeamEmail
      ? queueStatement(env, {
          template: "finance_new_request", eventKey: `info-answered:${row.id}:${at}`, requestId: row.id,
          to: settings.financeTeamEmail, toName: "Finance team", onlyIf: guardRef,
          payload: { ...emailPayload(row, base), status: "UNDER_REVIEW", duplicateCount: 0, requestorName }
        })
      : null
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

/** A requestor can withdraw their own request while it is still pending. */
export async function requestorCancel(env, row, reason, ctx) {
  if (!REQUESTOR_CANCELLABLE.includes(row.status)) {
    throw new UserError(
      `This request is ${REQUEST_STATUS_LABELS[row.status].toLowerCase()}, so it can no longer be withdrawn. Please contact the finance team.`
    );
  }
  return cancelRequest(env, row, reason, {
    ...ctx,
    actor: { kind: "requestor", email: row.email, request: ctx.request },
    actorName: `${row.first_name} ${row.last_name}`.trim(),
    byRequestor: true
  });
}

// ───────────────────────────── Admin actions ─────────────────────────────

export async function startReview(env, row, admin, ctx) {
  const { settings, request, base } = ctx;
  assertTransition("start_review", row.status, "UNDER_REVIEW");
  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const guardRef = { requestId: row.id, opId };

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, status = 'UNDER_REVIEW',
                review_started_at = COALESCE(review_started_at, ?),
                version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND status = 'SUBMITTED'`
      ).bind(opId, at, at, row.id, version),
      "Someone else has already picked this up."
    ),
    historyStatement(env, {
      requestId: row.id, opId, from: row.status, to: "UNDER_REVIEW",
      actorKind: "admin", actorName: admin.name
    }),
    auditStatement(env, {
      actor: { kind: "admin", name: admin.name, request }, action: "request.review_started",
      entityType: "payment_request", entityId: row.id, reference: row.reference,
      summary: `${admin.name} started reviewing ${row.reference}`, onlyIf: guardRef
    }),
    queueStatement(env, {
      template: "requestor_under_review", eventKey: `under-review:${row.id}`, requestId: row.id,
      to: row.email, toName: `${row.first_name} ${row.last_name}`.trim(), onlyIf: guardRef,
      payload: { ...emailPayload(row, base), status: "UNDER_REVIEW" }
    })
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

export async function requestInformation(env, row, message, admin, ctx) {
  const { settings, request, base } = ctx;
  assertTransition("request_info", row.status, "INFORMATION_REQUIRED");
  const text = clean(message, 4000);
  if (text.length < 5) {
    throw new UserError("Say what's needed, so the person knows what to send.", { message: "Say what's needed" });
  }

  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const guardRef = { requestId: row.id, opId };

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, status = 'INFORMATION_REQUIRED', version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND status IN ('SUBMITTED','UNDER_REVIEW')`
      ).bind(opId, at, row.id, version),
      "Someone else has just changed this request. Please reload and try again."
    ),
    commentStatement(env, {
      requestId: row.id, opId, authorKind: "admin", authorName: admin.name,
      kind: "INFO_REQUEST", visibility: "REQUESTOR", body: text
    }),
    historyStatement(env, {
      requestId: row.id, opId, from: row.status, to: "INFORMATION_REQUIRED",
      actorKind: "admin", actorName: admin.name, reason: text.slice(0, 200)
    }),
    auditStatement(env, {
      actor: { kind: "admin", name: admin.name, request }, action: "request.info_requested",
      entityType: "payment_request", entityId: row.id, reference: row.reference,
      summary: `${admin.name} asked for more information on ${row.reference}`,
      after: { message: text }, onlyIf: guardRef
    }),
    queueStatement(env, {
      template: "requestor_info_required", eventKey: `info-required:${row.id}:${at}`, requestId: row.id,
      to: row.email, toName: `${row.first_name} ${row.last_name}`.trim(), onlyIf: guardRef,
      payload: { ...emailPayload(row, base), status: "INFORMATION_REQUIRED", message: text }
    })
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

/**
 * Approve, for an amount up to what was asked for. The approved amount becomes
 * a commitment in the ledger, and the requested amount leaves the pipeline, so
 * the two are never double-counted.
 */
export async function approveRequest(env, row, { approvedPence, note }, admin, ctx) {
  const { settings, request, base } = ctx;
  assertTransition("approve", row.status, "APPROVED");

  if (row.duplicate_state === "FLAGGED") {
    throw new UserError(
      "This request is flagged as a possible duplicate. Clear the flag first, saying why it isn't one, and then approve it.",
      { duplicate: "Clear the duplicate flag first" }
    );
  }
  if (blocksSelfApproval(settings, admin, row)) {
    throw new UserError(
      `${row.first_name} ${row.last_name} submitted this request, and you're signed in under the same name. Someone else needs to approve it. (Finance can allow this in Settings.)`
    );
  }
  const requested = Number(row.requested_pence);
  const amount = Math.round(Number(approvedPence));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new UserError("Enter the amount to approve.", { approvedPence: "Enter the amount to approve" });
  }
  if (amount > requested) {
    throw new UserError(
      `You can't approve more than the ${formatMoney(requested)} that was asked for.`,
      { approvedPence: `${formatMoney(requested)} was requested` }
    );
  }

  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const effectiveDate = dateInZone();
  const guardRef = { requestId: row.id, opId };

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, status = 'APPROVED', approved_pence = ?,
                approved_at = ?, approved_by = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND status IN ('SUBMITTED','UNDER_REVIEW')
            AND duplicate_state <> 'FLAGGED'
            AND ? <= requested_pence`
      ).bind(opId, amount, at, admin.name, at, row.id, version, amount),
      "Someone else has just changed this request. Please reload and try again."
    ),
    // Out of the pipeline…
    ledgerStatement(env, {
      type: "REQUEST_WITHDRAWN", requestId: row.id, opId,
      amountPence: -requested, effectiveDate, actorName: admin.name, note: "Decision made"
    }),
    // …and into commitments.
    ledgerStatement(env, {
      type: "APPROVED", requestId: row.id, opId,
      amountPence: amount, effectiveDate, actorName: admin.name,
      note: amount === requested ? null : `Approved ${formatMoney(amount)} of ${formatMoney(requested)} requested`
    }),
    historyStatement(env, {
      requestId: row.id, opId, from: row.status, to: "APPROVED",
      actorKind: "admin", actorName: admin.name, reason: note || null, effectiveDate
    }),
    note
      ? commentStatement(env, {
          requestId: row.id, opId, authorKind: "admin", authorName: admin.name,
          kind: "NOTE", visibility: "REQUESTOR", body: clean(note, 2000)
        })
      : null,
    auditStatement(env, {
      actor: { kind: "admin", name: admin.name, request }, action: "request.approved",
      entityType: "payment_request", entityId: row.id, reference: row.reference,
      summary: `${admin.name} approved ${row.reference} for ${formatMoney(amount)}`,
      before: { status: row.status, requestedPence: requested },
      after: { approvedPence: amount, note: note || null },
      onlyIf: guardRef
    }),
    queueStatement(env, {
      template: "requestor_approved", eventKey: `approved:${row.id}`, requestId: row.id,
      to: row.email, toName: `${row.first_name} ${row.last_name}`.trim(), onlyIf: guardRef,
      payload: { ...emailPayload(row, base), status: "APPROVED", approvedPence: amount, requestedPence: requested }
    })
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

export async function rejectRequest(env, row, reason, admin, ctx) {
  const { settings, request, base } = ctx;
  assertTransition("reject", row.status, "REJECTED");
  const text = clean(reason, 2000);
  if (text.length < 5) {
    throw new UserError("Please say why, so the person knows what to do next.", { reason: "Please say why" });
  }

  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const effectiveDate = dateInZone();
  const guardRef = { requestId: row.id, opId };
  const requested = Number(row.requested_pence || 0);

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, status = 'REJECTED', rejected_at = ?, rejection_reason = ?,
                version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND status IN ('SUBMITTED','UNDER_REVIEW','INFORMATION_REQUIRED')`
      ).bind(opId, at, text, at, row.id, version),
      "Someone else has just changed this request. Please reload and try again."
    ),
    requested
      ? ledgerStatement(env, {
          type: "REQUEST_WITHDRAWN", requestId: row.id, opId,
          amountPence: -requested, effectiveDate, actorName: admin.name, note: "Rejected"
        })
      : null,
    historyStatement(env, {
      requestId: row.id, opId, from: row.status, to: "REJECTED",
      actorKind: "admin", actorName: admin.name, reason: text, effectiveDate
    }),
    auditStatement(env, {
      actor: { kind: "admin", name: admin.name, request }, action: "request.rejected",
      entityType: "payment_request", entityId: row.id, reference: row.reference,
      summary: `${admin.name} rejected ${row.reference}`, after: { reason: text }, onlyIf: guardRef
    }),
    queueStatement(env, {
      template: "requestor_rejected", eventKey: `rejected:${row.id}`, requestId: row.id,
      to: row.email, toName: `${row.first_name} ${row.last_name}`.trim(), onlyIf: guardRef,
      payload: { ...emailPayload(row, base), status: "REJECTED", reason: text }
    })
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

/**
 * Cancel. An approved request also gives back whatever is left of its
 * commitment, so the outstanding figure on the dashboard stays true.
 */
/**
 * The venues team hand an approved request to the church office to pay.
 *
 * Nothing about the status changes — it stays APPROVED. What changes is who is
 * holding it, and that is the whole point of the step: until this runs, the
 * office cannot record a payment, and the database says so as well as the API
 * (vp_payments_require_handover in src/vp/ddl.js).
 *
 * Handing over twice is refused by the guard rather than quietly queueing the
 * office a second email about the same request.
 */
export async function sendToOffice(env, row, note, admin, ctx) {
  const { settings, request, base } = ctx;
  if (!canSendToOffice(row)) {
    throw new TransitionError(
      row.sent_to_office_at
        ? "This has already gone to the church office."
        : `This request is ${String(row.status).replace(/_/g, " ").toLowerCase()}, so it can't be sent to the church office.`
    );
  }

  const text = clean(note, 2000);
  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const guardRef = { requestId: row.id, opId };

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, sent_to_office_at = ?, sent_to_office_by = ?,
                version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND status = 'APPROVED' AND sent_to_office_at IS NULL`
      ).bind(opId, at, admin.name, at, row.id, version),
      "Someone else has already sent this to the church office."
    ),
    commentStatement(env, {
      requestId: row.id, opId, authorKind: "admin", authorName: admin.name,
      kind: "SYSTEM", visibility: "REQUESTOR",
      body: text
        ? `Approved and sent to the church office for payment. ${text}`
        : "Approved and sent to the church office for payment."
    }),
    auditStatement(env, {
      actor: { kind: "admin", name: admin.name, request }, action: "request.sent_to_office",
      entityType: "payment_request", entityId: row.id, reference: row.reference,
      summary: `${admin.name} sent ${row.reference} to the church office for payment`,
      onlyIf: guardRef
    }),
    // The office are told there is money to pay.
    queueStatement(env, {
      template: "office_ready_for_payment", eventKey: `to-office:${row.id}`, requestId: row.id,
      to: officeEmail(env, settings), toName: "Church office", onlyIf: guardRef,
      payload: { ...emailPayload(row, base), sentBy: admin.name, note: text }
    }),
    // And so is the requestor: "approved" on its own doesn't tell them who has
    // it now or who to chase.
    queueStatement(env, {
      template: "requestor_sent_to_office", eventKey: `requestor-to-office:${row.id}`, requestId: row.id,
      to: row.email, toName: `${row.first_name} ${row.last_name}`.trim(), onlyIf: guardRef,
      payload: { ...emailPayload(row, base), sentBy: admin.name }
    })
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

/**
 * The church office send one back to the venues team, with a reason.
 *
 * Only possible while nothing has been paid: once money is out, the request is
 * corrected or cancelled instead, never handed back with a payment already
 * against it. The reason is required — "sent back" with no explanation makes
 * the venues team guess.
 */
export async function returnToVenues(env, row, reason, admin, ctx) {
  const { settings, request, base } = ctx;
  if (!canReturnToVenues(row)) {
    throw new TransitionError(
      row.status === "PARTIALLY_PAID"
        ? "Part of this has already been paid, so it can't go back to the venues team. Reverse the payment or cancel it instead."
        : "The church office isn't holding this, so there's nothing to send back."
    );
  }

  const text = clean(reason, 2000);
  if (text.length < 3) {
    throw new UserError("Please say why you're sending it back.", { reason: "Please give a reason" });
  }

  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const guardRef = { requestId: row.id, opId };

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, sent_to_office_at = NULL, sent_to_office_by = NULL,
                returned_at = ?, returned_by = ?, returned_reason = ?,
                version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND status = 'APPROVED' AND sent_to_office_at IS NOT NULL`
      ).bind(opId, at, admin.name, text, at, row.id, version),
      "Someone else has already dealt with this."
    ),
    commentStatement(env, {
      requestId: row.id, opId, authorKind: "admin", authorName: admin.name,
      kind: "SYSTEM", visibility: "REQUESTOR",
      body: `Sent back to the venues team by the church office. ${text}`
    }),
    auditStatement(env, {
      actor: { kind: "admin", name: admin.name, request }, action: "request.returned_to_venues",
      entityType: "payment_request", entityId: row.id, reference: row.reference,
      summary: `${admin.name} sent ${row.reference} back to the venues team`,
      onlyIf: guardRef
    }),
    queueStatement(env, {
      template: "venues_returned", eventKey: `returned:${row.id}:${at}`, requestId: row.id,
      to: venuesEmail(env, settings), toName: "Venues team", onlyIf: guardRef,
      payload: { ...emailPayload(row, base), returnedBy: admin.name, reason: text }
    })
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

export async function cancelRequest(env, row, reason, ctx) {
  const { settings, request, base, byRequestor = false } = ctx;
  const admin = ctx.admin || null;
  const actorName = ctx.actorName || (admin ? admin.name : `${row.first_name} ${row.last_name}`.trim());
  assertTransition("cancel", row.status, "CANCELLED");
  const text = clean(reason, 2000);
  if (text.length < 5) throw new UserError("Please say why it's being cancelled.", { reason: "Please say why" });

  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();
  const effectiveDate = dateInZone();
  const guardRef = { requestId: row.id, opId };
  const wasApproved = APPROVED_STATUSES.includes(row.status);
  const requested = Number(row.requested_pence || 0);
  const approved = Number(row.approved_pence || 0);
  const paid = Number(row.paid_pence || 0);
  const released = Math.max(0, approved - paid);

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, status = 'CANCELLED', cancelled_at = ?, cancellation_reason = ?,
                version = version + 1, updated_at = ?
          WHERE id = ? AND version = ?
            AND status IN ('SUBMITTED','UNDER_REVIEW','INFORMATION_REQUIRED','APPROVED','PARTIALLY_PAID')`
      ).bind(opId, at, text, at, row.id, version),
      "Someone else has just changed this request. Please reload and try again."
    ),
    // Pending money leaves the pipeline; approved money gives back what's unspent.
    !wasApproved && requested
      ? ledgerStatement(env, {
          type: "REQUEST_WITHDRAWN", requestId: row.id, opId,
          amountPence: -requested, effectiveDate, actorName, note: "Cancelled"
        })
      : null,
    wasApproved && released
      ? ledgerStatement(env, {
          type: "COMMITMENT_CANCELLED", requestId: row.id, opId,
          amountPence: -released, effectiveDate, actorName,
          note: `Cancelled with ${formatMoney(released)} unpaid`
        })
      : null,
    historyStatement(env, {
      requestId: row.id, opId, from: row.status, to: "CANCELLED",
      actorKind: byRequestor ? "requestor" : "admin", actorName, reason: text, effectiveDate
    }),
    auditStatement(env, {
      actor: ctx.actor || { kind: "admin", name: actorName, request },
      action: "request.cancelled", entityType: "payment_request", entityId: row.id,
      reference: row.reference,
      summary: `${actorName} cancelled ${row.reference}${released ? ` (${formatMoney(released)} released)` : ""}`,
      after: { reason: text, releasedPence: released }, onlyIf: guardRef
    }),
    queueStatement(env, {
      template: "requestor_cancelled", eventKey: `cancelled:${row.id}`, requestId: row.id,
      to: row.email, toName: `${row.first_name} ${row.last_name}`.trim(), onlyIf: guardRef,
      payload: {
        ...emailPayload(row, base), status: "CANCELLED", reason: text,
        by: byRequestor ? null : actorName
      }
    }),
    // A requestor withdrawing their own request is worth telling finance about;
    // finance cancelling it themselves is not.
    byRequestor && settings.financeTeamEmail
      ? queueStatement(env, {
          template: "finance_new_request", eventKey: `finance-cancelled:${row.id}`, requestId: row.id,
          to: settings.financeTeamEmail, toName: "Finance team", onlyIf: guardRef,
          payload: { ...emailPayload(row, base), status: "CANCELLED", requestorName: actorName, duplicateCount: 0 }
        })
      : null
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

/** Confirm a flagged request isn't a duplicate, with a reason, so it can be approved. */
export async function clearDuplicateFlag(env, row, reason, admin, ctx) {
  const { settings, request } = ctx;
  if (row.duplicate_state !== "FLAGGED") throw new UserError("That request isn't flagged as a duplicate.");
  const text = clean(reason, 2000);
  if (text.length < 5) {
    throw new UserError("Please say why this isn't a duplicate.", { reason: "Please say why this isn't a duplicate" });
  }

  const version = Number(row.version);
  const opId = uuid();
  const at = nowISO();

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests
            SET last_op_id = ?, duplicate_state = 'CLEARED', duplicate_cleared_by = ?,
                duplicate_cleared_at = ?, duplicate_clear_reason = ?,
                version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND duplicate_state = 'FLAGGED'`
      ).bind(opId, admin.name, at, text, at, row.id, version),
      "Someone else has just cleared this flag."
    ),
    commentStatement(env, {
      requestId: row.id, opId, authorKind: "admin", authorName: admin.name,
      kind: "SYSTEM", visibility: "INTERNAL", body: `Duplicate flag cleared: ${text}`
    }),
    auditStatement(env, {
      actor: { kind: "admin", name: admin.name, request }, action: "request.duplicate_cleared",
      entityType: "payment_request", entityId: row.id, reference: row.reference,
      summary: `${admin.name} confirmed ${row.reference} is not a duplicate`,
      before: { duplicateReasons: fromJson(row.duplicate_reasons, []) }, after: { reason: text },
      onlyIf: { requestId: row.id, opId }
    })
  ]);
  return requestView(await getRequestById(env, row.id), { dueSoonDays: settings.dueSoonDays });
}

/** A note on a request. Internal notes are never shown on the tracking page. */
export async function addComment(env, row, body, admin, ctx, { internal = false } = {}) {
  const { request, base } = ctx;
  const text = clean(body, 4000);
  if (text.length < 2) throw new UserError("Write the note first.", { body: "Write the note first" });

  const version = Number(row.version);
  const opId = uuid();
  const guardRef = { requestId: row.id, opId };

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_requests SET last_op_id = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND version = ?`
      ).bind(opId, nowISO(), row.id, version),
      "Someone else has just changed this request. Please reload and try again."
    ),
    commentStatement(env, {
      requestId: row.id, opId, authorKind: "admin", authorName: admin.name,
      kind: "NOTE", visibility: internal ? "INTERNAL" : "REQUESTOR", body: text
    }),
    auditStatement(env, {
      actor: { kind: "admin", name: admin.name, request },
      action: internal ? "request.internal_note" : "request.note",
      entityType: "payment_request", entityId: row.id, reference: row.reference,
      summary: `${admin.name} added ${internal ? "an internal note" : "a note"} to ${row.reference}`,
      onlyIf: guardRef
    }),
    internal
      ? null
      : queueStatement(env, {
          template: "requestor_info_required", eventKey: `note:${row.id}:${nowISO()}`, requestId: row.id,
          to: row.email, toName: `${row.first_name} ${row.last_name}`.trim(), onlyIf: guardRef,
          payload: { ...emailPayload(row, base), message: text }
        })
  ]);
  return getComments(env, row.id, { internal: true });
}

// ───────────────────────────── Lists ─────────────────────────────

const DATE_COLUMNS = {
  submitted: "substr(r.submitted_at, 1, 10)",
  invoice: "r.invoice_date",
  due: "r.due_date",
  booking: "r.booking_start_date",
  approved: "substr(r.approved_at, 1, 10)"
};

const SORTS = {
  submitted_desc: "r.submitted_at DESC",
  submitted_asc: "r.submitted_at ASC",
  due_asc: "r.due_date ASC, r.submitted_at ASC",
  due_desc: "r.due_date DESC",
  amount_desc: "COALESCE(r.approved_pence, r.requested_pence) DESC",
  amount_asc: "COALESCE(r.approved_pence, r.requested_pence) ASC",
  reference_asc: "r.reference ASC"
};

export const LIST_DATE_FIELDS = Object.keys(DATE_COLUMNS);
export const LIST_SORTS = Object.keys(SORTS);

/** The review queue, with the filters the admin screen offers. */
export async function listRequests(env, filters = {}) {
  const {
    status = [], branchId = "", venueId = "", query = "", dateField = "submitted",
    from = "", to = "", dueState = "", duplicatesOnly = false, stage = "",
    limit = 100, offset = 0, sort = "submitted_desc", dueSoonDays = 7
  } = filters;

  const where = ["r.status <> 'DRAFT'"];
  const binds = [];

  const statuses = (Array.isArray(status) ? status : [status]).filter((s) => REQUEST_STATUS_LABELS[s]);
  if (statuses.length) {
    where.push(`r.status IN (${statuses.map(() => "?").join(",")})`);
    binds.push(...statuses);
  }
  if (branchId) {
    where.push("r.branch_id = ?");
    binds.push(branchId);
  }
  if (venueId) {
    where.push("r.venue_id = ?");
    binds.push(venueId);
  }
  if (duplicatesOnly) where.push("r.duplicate_state = 'FLAGGED'");

  // Which team is holding it.
  //
  // OFFICE is the church office's own queue: approved, handed over, not yet
  // fully paid. AWAITING_HANDOVER is the list that would otherwise grow
  // quietly with nobody owning it — approved by the venues team and never
  // passed on, so the requestor is waiting and no one is acting.
  if (stage === "OFFICE") {
    where.push("r.sent_to_office_at IS NOT NULL AND r.status IN ('APPROVED', 'PARTIALLY_PAID')");
  } else if (stage === "VENUES") {
    where.push("r.sent_to_office_at IS NULL AND r.status IN ('SUBMITTED', 'UNDER_REVIEW', 'INFORMATION_REQUIRED', 'APPROVED')");
  } else if (stage === "AWAITING_HANDOVER") {
    where.push("r.status = 'APPROVED' AND r.sent_to_office_at IS NULL");
  }

  const dateColumn = DATE_COLUMNS[dateField] || DATE_COLUMNS.submitted;
  if (from) {
    where.push(`${dateColumn} >= ?`);
    binds.push(from);
  }
  if (to) {
    where.push(`${dateColumn} <= ?`);
    binds.push(to);
  }
  if (String(query).trim()) {
    const like = likePattern(String(query).trim());
    where.push(`(r.reference LIKE ? ESCAPE '\\' OR r.invoice_number LIKE ? ESCAPE '\\'
                 OR r.first_name LIKE ? ESCAPE '\\' OR r.last_name LIKE ? ESCAPE '\\'
                 OR r.email LIKE ? ESCAPE '\\' OR v.name LIKE ? ESCAPE '\\'
                 OR r.event_name LIKE ? ESCAPE '\\')`);
    binds.push(like, like, like, like, like, like, like);
  }
  const live = `('SUBMITTED','UNDER_REVIEW','INFORMATION_REQUIRED','APPROVED','PARTIALLY_PAID')`;
  if (dueState === "OVERDUE") {
    where.push(`r.due_date < ? AND r.status IN ${live}`);
    binds.push(today());
  } else if (dueState === "DUE_SOON") {
    where.push(`r.due_date >= ? AND r.due_date <= ? AND r.status IN ${live}`);
    binds.push(today(), new Date(Date.parse(today() + "T00:00:00Z") + dueSoonDays * 86400000).toISOString().slice(0, 10));
  }

  const orderBy = SORTS[sort] || SORTS.submitted_desc;
  const whereSql = `WHERE ${where.join(" AND ")}`;

  const [rows, totals] = await Promise.all([
    all(env, `${SELECT_REQUEST} ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`, ...binds, limit, offset),
    first(
      env,
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(r.requested_pence), 0) AS requested,
              COALESCE(SUM(r.approved_pence), 0) AS approved,
              COALESCE(SUM(r.paid_pence), 0) AS paid
         FROM vp_requests r
         LEFT JOIN vp_venues v ON v.id = r.venue_id
         ${whereSql}`,
      ...binds
    )
  ]);

  return {
    requests: rows.map((r) => requestView(r, { dueSoonDays })),
    total: Number(totals.count),
    totals: {
      requestedPence: Number(totals.requested),
      approvedPence: Number(totals.approved),
      paidPence: Number(totals.paid),
      outstandingPence: Number(totals.approved) - Number(totals.paid)
    }
  };
}

/** Everything that happened to a request, oldest first — the admin timeline. */
export async function requestTimeline(env, requestId) {
  const [history, comments, payments, documents, audit] = await Promise.all([
    getStatusHistory(env, requestId),
    getComments(env, requestId, { internal: true }),
    getPayments(env, requestId),
    listRequestDocuments(env, requestId, { includeSuperseded: true }),
    all(
      env,
      `SELECT action, actor_kind, actor_name, actor_email, summary, created_at
         FROM vp_audit_log
        WHERE (entity_type = 'payment_request' AND entity_id = ?)
           OR (request_reference IS NOT NULL AND request_reference = (SELECT reference FROM vp_requests WHERE id = ?))
        ORDER BY created_at`,
      requestId, requestId
    )
  ]);
  return { history, comments, payments, documents, audit };
}

/**
 * Only these audit actions say something the other four sources don't. Status
 * changes, notes, payments and uploads are already in the timeline from their
 * own tables; replaying the audit log wholesale would show everything twice.
 */
const TIMELINE_AUDIT_ACTIONS = new Set([
  "request.duplicate_cleared",
  "request.updated_by_requestor",
  "document.replaced",
  "document.quarantine_cleared"
]);

/**
 * The five sources flattened into one list of events, oldest first, in the
 * shape the pages render. Both the review screen and the requestor's tracking
 * page read this, so an event is worded once; `internal: false` drops the
 * entries a requestor must never see, server-side, rather than relying on the
 * page to hide them.
 */
export function timelineEvents(groups, { internal = false } = {}) {
  const events = [];

  for (const h of groups.history || []) {
    const to = REQUEST_STATUS_LABELS[h.to_status] || h.to_status;
    events.push({
      type: "STATUS",
      kind: h.to_status,
      at: h.created_at,
      effectiveDate: h.effective_date,
      actorName: h.actor_name || "",
      actorKind: h.actor_kind,
      fromStatus: h.from_status,
      toStatus: h.to_status,
      visibility: "REQUESTOR",
      summary: h.from_status
        ? `${to}${h.actor_name ? ` — by ${h.actor_name}` : ""}`
        : `Created as ${to.toLowerCase()}`,
      body: h.reason || ""
    });
  }

  for (const c of groups.comments || []) {
    if (!internal && c.visibility === "INTERNAL") continue;
    events.push({
      type: "COMMENT",
      kind: c.kind,
      at: c.created_at,
      actorName: c.author_name || "",
      actorKind: c.author_kind,
      visibility: c.visibility,
      summary: {
        INFO_REQUEST: "Information requested",
        INFO_RESPONSE: "The requestor replied",
        SYSTEM: "System note",
        NOTE: c.visibility === "INTERNAL" ? "Internal note" : "Note"
      }[c.kind] || "Note",
      body: c.body || ""
    });
  }

  for (const p of groups.payments || []) {
    const amount = formatMoney(p.amount_pence);
    events.push({
      type: "PAYMENT",
      kind: p.kind,
      at: p.recorded_at,
      effectiveDate: p.payment_date,
      paymentId: p.id,
      amountPence: Number(p.amount_pence),
      actorName: p.recorded_by || "",
      actorKind: "admin",
      visibility: "REQUESTOR",
      reference: p.transaction_reference || "",
      summary: p.kind === "PAYMENT"
        ? `${amount} paid${p.method ? ` by ${(PAYMENT_METHOD_LABELS[p.method] || p.method).toLowerCase()}` : ""}`
        : p.kind === "REVERSAL"
          ? `${amount} reversed`
          : `${amount} adjustment`,
      // The reason for a correction matters more than the note on a payment,
      // so it is the one that shows.
      body: p.reason || p.comments || ""
    });
  }

  // listRequestDocuments returns views, so these are camelCase already.
  for (const d of groups.documents || []) {
    events.push({
      type: "DOCUMENT",
      kind: d.kind,
      at: d.createdAt,
      documentId: d.id,
      actorName: d.uploadedBy || "",
      actorKind: "requestor",
      visibility: "REQUESTOR",
      summary: `${DOCUMENT_KIND_LABELS[d.kind] || "Document"} attached`,
      body: d.name || ""
    });
  }

  if (internal) {
    for (const a of groups.audit || []) {
      if (!TIMELINE_AUDIT_ACTIONS.has(a.action)) continue;
      events.push({
        type: "AUDIT",
        kind: a.action,
        at: a.created_at,
        actorName: a.actor_name || "",
        actorKind: a.actor_kind,
        visibility: "INTERNAL",
        summary: a.summary || a.action,
        body: ""
      });
    }
  }

  events.sort((a, b) => String(a.at).localeCompare(String(b.at)));

  // A status change records its reason, and the comment or payment that caused
  // it records the same words again — written twice on purpose, so neither
  // table depends on the other. The reader doesn't need to see it twice, so
  // where the detail is already on a sibling event, the status line keeps the
  // spine and drops the echo.
  //
  // The two rows go in one batch but call nowISO() separately, so their
  // timestamps can land a millisecond apart. Pairing them on an exact string
  // match left the echo in place whenever the clock ticked mid-batch, which is
  // why this allows a few seconds' drift instead.
  const SAME_MOMENT_MS = 5000;
  const near = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) <= SAME_MOMENT_MS;
  for (const e of events) {
    if (e.type !== "STATUS" || !e.body) continue;
    const echoed = events.some((other) =>
      other !== e && other.type !== "STATUS" && near(other.at, e.at) &&
      (other.body === e.body || (other.type === "PAYMENT" && /^(Paid|Reversed|Adjusted) £/.test(e.body)))
    );
    if (echoed) e.body = "";
  }

  return events;
}

/** Every request for an email address — the "lost your link?" page. */
export async function requestsForEmail(env, email) {
  return all(
    env,
    `SELECT r.id, r.reference, r.status, r.access_token, r.submitted_at, v.name AS venue_name
       FROM vp_requests r LEFT JOIN vp_venues v ON v.id = r.venue_id
      WHERE r.email = ? AND r.status <> 'DRAFT'
      ORDER BY r.submitted_at DESC
      LIMIT 50`,
    String(email || "").trim().toLowerCase()
  );
}
