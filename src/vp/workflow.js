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

const ACTION_PAST = {
  submit: "submitted",
  start_review: "moved to review",
  request_info: "sent back for information",
  respond_info: "answered",
  approve: "approved",
  reject: "rejected",
  cancel: "cancelled",
  payment: "paid",
  correction: "corrected"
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
