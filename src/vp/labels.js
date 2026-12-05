/**
 * Human-readable labels for the Venue Payments enums, and the badge tone each
 * status uses. Ported from the reference's src/lib/labels.ts. Shared with the
 * browser through /api/vp/config, so the wording only exists once.
 */

export const REQUEST_STATUS_LABELS = {
  DRAFT: "Draft",
  SUBMITTED: "Submitted",
  UNDER_REVIEW: "Under Review",
  INFORMATION_REQUIRED: "Information Required",
  APPROVED: "Approved",
  PARTIALLY_PAID: "Partially Paid",
  PAID: "Paid",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled"
};
export const REQUEST_STATUSES = Object.keys(REQUEST_STATUS_LABELS);

export const PURPOSE_LABELS = {
  SUNDAY_SERVICE: "Sunday service",
  MIDWEEK_SERVICE: "Midweek service",
  CONFERENCE: "Conference",
  SPECIAL_CHURCH_EVENT: "Special church event",
  DEPARTMENTAL_EVENT: "Departmental event",
  OUTREACH_PROGRAMME: "Outreach programme",
  TRAINING_OR_MEETING: "Training or meeting",
  REHEARSAL: "Rehearsal",
  OTHER: "Other"
};

export const FREQUENCY_LABELS = {
  ONE_OFF: "One-off booking",
  WEEKLY: "Weekly",
  FORTNIGHTLY: "Fortnightly",
  MONTHLY: "Monthly",
  RECURRING: "Recurring booking",
  OTHER: "Other"
};

export const PAYMENT_TYPE_LABELS = {
  FULL_PAYMENT: "Full payment",
  DEPOSIT: "Deposit",
  INSTALMENT: "Instalment",
  OUTSTANDING_BALANCE: "Outstanding balance"
};

export const PAYMENT_METHOD_LABELS = {
  BANK_TRANSFER: "Bank transfer",
  DEBIT_CARD: "Debit card",
  CREDIT_CARD: "Credit card",
  DIRECT_DEBIT: "Direct debit",
  CHEQUE: "Cheque",
  OTHER: "Other"
};

export const PAYMENT_KIND_LABELS = {
  PAYMENT: "Payment",
  REVERSAL: "Reversal",
  ADJUSTMENT: "Adjustment"
};

export const DOCUMENT_KIND_LABELS = {
  INVOICE: "Invoice",
  BOOKING_CONFIRMATION: "Booking confirmation",
  SUPPORTING: "Supporting document",
  PROOF_OF_PAYMENT: "Proof of payment",
  CREDIT_NOTE: "Credit note",
  CORRESPONDENCE: "Correspondence"
};

export const OUTBOX_STATUS_LABELS = {
  PENDING: "Queued",
  SENDING: "Sending",
  SENT: "Sent",
  FAILED: "Failed",
  CANCELLED: "Cancelled"
};

/** Badge colour family per status — maps to the .badge--vp-* classes in the CSS. */
export const STATUS_TONE = {
  DRAFT: "draft",
  SUBMITTED: "submitted",
  UNDER_REVIEW: "review",
  INFORMATION_REQUIRED: "info",
  APPROVED: "approved",
  PARTIALLY_PAID: "partial",
  PAID: "paid",
  REJECTED: "declined",
  CANCELLED: "cancelled"
};

/** "UNDER_REVIEW" -> "under review", for sentences. */
export const humanStatus = (s) => String(s ?? "").replace(/_/g, " ").toLowerCase();
