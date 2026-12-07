/**
 * The payment request state machine. Ported from the reference's
 * src/lib/workflow.ts.
 *
 * Every status change goes through assertTransition here, and the
 * vp_requests_valid_transition trigger in src/vp/ddl.js enforces the same
 * table in the database — so a bug in one layer can't corrupt the workflow.
 */

const T = {
  submit:       { from: ["DRAFT"], to: ["SUBMITTED"] },
  start_review: { from: ["SUBMITTED"], to: ["UNDER_REVIEW"] },
  request_info: { from: ["SUBMITTED", "UNDER_REVIEW"], to: ["INFORMATION_REQUIRED"] },
  respond_info: { from: ["INFORMATION_REQUIRED"], to: ["UNDER_REVIEW"] },
  approve:      { from: ["SUBMITTED", "UNDER_REVIEW"], to: ["APPROVED"] },
  reject:       { from: ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED"], to: ["REJECTED"] },
  // Partly paid can still be cancelled: a booking sometimes falls through
  // after a deposit has gone out. Fully paid cannot — reverse the payment
  // first, which is a correction, not a cancellation.
  cancel:       { from: ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED", "APPROVED", "PARTIALLY_PAID"], to: ["CANCELLED"] },
  payment:      { from: ["APPROVED", "PARTIALLY_PAID"], to: ["APPROVED", "PARTIALLY_PAID", "PAID"] },
  // APPROVED is included because a payment that has been reversed in full
  // leaves the request approved again, and its other payments may still need
  // correcting.
  correction:   { from: ["APPROVED", "PARTIALLY_PAID", "PAID"], to: ["APPROVED", "PARTIALLY_PAID", "PAID"] }
};

/**
 * The handover stage, which sits on top of APPROVED rather than beside it.
 *
 * 'SENT_TO_OFFICE' is not a status: adding one would mean altering the CHECK
 * constraint on vp_requests.status, which SQLite can only do by rebuilding the
 * table. A stage column needs no rebuild and the database still enforces it —
 * see vp_payments_require_handover in src/vp/ddl.js, which refuses a payment
 * against a request that has not been handed over.
 */
export const STAGE = {
  /** With the venues team: not approved yet, or approved and not handed over. */
  VENUES: "VENUES",
  /** Handed to the church office, waiting to be paid. */
  OFFICE: "OFFICE",
  /** Nothing further to do: paid, rejected or cancelled. */
  DONE: "DONE"
};

/** Where a request is now, from the row. */
export function stageOf(row) {
  const status = row && row.status;
  if (status === "PAID" || status === "REJECTED" || status === "CANCELLED") return STAGE.DONE;
  const handedOver = !!(row && (row.sent_to_office_at || row.sentToOfficeAt));
  if ((status === "APPROVED" || status === "PARTIALLY_PAID") && handedOver) return STAGE.OFFICE;
  return STAGE.VENUES;
}

export const STAGE_LABELS = {
  VENUES: "With the venues team",
  OFFICE: "With the church office",
  DONE: "Finished"
};

/**
 * What a requestor is told, which is the thing they actually want to know:
 * who is holding it and what happens next.
 */
export const STAGE_EXPLAIN = {
  VENUES: "The venues team are checking this against the booking.",
  OFFICE: "The venues team have approved it and passed it to the church office to pay.",
  DONE: "Nothing further is needed."
};

/** Only an approved request that hasn't gone over yet can be handed over. */
export function canSendToOffice(row) {
  return row && row.status === "APPROVED" && !row.sent_to_office_at;
}

/**
 * The office can send back anything it is holding and hasn't part-paid.
 *
 * Once money has gone out, sending back would leave the venues team holding a
 * request the office has already partly paid — so a part-paid request is
 * corrected or cancelled instead, never returned.
 */
export function canReturnToVenues(row) {
  return row && row.status === "APPROVED" && !!row.sent_to_office_at;
}

export const ACTION_PAST = {
  submit: "submitted",
  start_review: "moved to review",
  request_info: "sent back for information",
  respond_info: "answered",
  approve: "approved",
  reject: "rejected",
  cancel: "cancelled",
  payment: "paid",
  correction: "corrected",
  send_to_office: "sent to the church office",
  return_to_venues: "sent back to the venues team"
};

export function canTransition(action, from, to) {
  const rule = T[action];
  if (!rule || !rule.from.includes(from)) return false;
  return to === undefined || rule.to.includes(to);
}

export class TransitionError extends Error {}

export function assertTransition(action, from, to) {
  if (!canTransition(action, from, to)) {
    throw new TransitionError(
      `This request is ${String(from).replace(/_/g, " ").toLowerCase()}, so it can't be ${ACTION_PAST[action]}.`
    );
  }
}

/** Status from the net amount paid against the amount approved (pence). */
export function paidStatus(paidPence, approvedPence) {
  if (paidPence <= 0) return "APPROVED";
  if (paidPence < approvedPence) return "PARTIALLY_PAID";
  return "PAID";
}

/** A requestor may edit while finance hasn't started, or when asked for information. */
export const REQUESTOR_EDITABLE = ["DRAFT", "SUBMITTED", "INFORMATION_REQUIRED"];
export const REQUESTOR_CANCELLABLE = ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED"];
/** Statuses that commit, or may commit, money against an invoice. */
export const ACTIVE_STATUSES = ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED", "APPROVED", "PARTIALLY_PAID", "PAID"];
export const PENDING_STATUSES = ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED"];
export const APPROVED_STATUSES = ["APPROVED", "PARTIALLY_PAID", "PAID"];

/** For SQL: ACTIVE_STATUSES as a parenthesised literal list. */
export const ACTIVE_SQL = `('${ACTIVE_STATUSES.join("','")}')`;
export const PENDING_SQL = `('${PENDING_STATUSES.join("','")}')`;
export const APPROVED_SQL = `('${APPROVED_STATUSES.join("','")}')`;
