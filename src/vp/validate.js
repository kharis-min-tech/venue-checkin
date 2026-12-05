/**
 * Validation for Venue Payments. A plain-JS port of the reference's
 * src/lib/validation.ts (zod), keeping its field names and its wording.
 *
 * Each validator returns { data, fields } where `fields` is a per-field map of
 * messages — the same shape the booking and requisitions endpoints already
 * return, so the front-end shows them against the right input. The browser
 * validates for speed; the server always re-validates, and is the only
 * authority.
 */
import { isDateString } from "./dates.js";
import { MAX_PENCE, stripMoney, toPence, toSignedPence } from "./money.js";
import { FREQUENCY_LABELS, PAYMENT_METHOD_LABELS, PAYMENT_TYPE_LABELS, PURPOSE_LABELS } from "./labels.js";
import { UK_POSTCODE_RE } from "./normalize.js";
import { COUNTRIES, countryNeedsPostcode } from "./countries.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9+()\-.\s]*$/;

const str = (v) => (typeof v === "string" ? v.trim() : v === null || v === undefined ? "" : String(v).trim());
const isUuid = (v) => typeof v === "string" && UUID_RE.test(v);

/** A small collector so each validator reads like the zod schema it replaces. */
class Check {
  constructor(raw) {
    this.raw = raw || {};
    this.fields = {};
    this.data = {};
  }
  fail(key, message) {
    if (!this.fields[key]) this.fields[key] = message;
    return undefined;
  }
  /** Required free text. */
  text(key, { max, required, label }) {
    const v = str(this.raw[key]);
    if (!v && required) return (this.data[key] = ""), this.fail(key, required);
    if (v.length > max) return (this.data[key] = v.slice(0, max)), this.fail(key, `${label} must be ${max} characters or fewer`);
    this.data[key] = v;
  }
  uuid(key, { required }) {
    const v = this.raw[key];
    if (!v && !required) return (this.data[key] = "");
    if (!isUuid(v)) return (this.data[key] = ""), this.fail(key, required || "Invalid selection");
    this.data[key] = v;
  }
  date(key, label) {
    const v = str(this.raw[key]);
    if (!v) return (this.data[key] = null), this.fail(key, `Enter the ${label}`);
    if (!isDateString(v)) return (this.data[key] = null), this.fail(key, `Enter a valid ${label}`);
    this.data[key] = v;
  }
  enum(key, labels, message) {
    const v = str(this.raw[key]);
    if (!Object.prototype.hasOwnProperty.call(labels, v)) return (this.data[key] = null), this.fail(key, message);
    this.data[key] = v;
  }
  /** A positive amount, stored as pence under `<key>Pence`. */
  money(key, label) {
    const raw = stripMoney(this.raw[key]);
    const v = str(raw);
    if (!v) return (this.data[key + "Pence"] = null), this.fail(key, `Enter the ${label}`);
    const pence = toPence(v);
    if (pence === null) return (this.data[key + "Pence"] = null), this.fail(key, `Enter the ${label} as a number, e.g. 250 or 250.00`);
    if (pence <= 0) return (this.data[key + "Pence"] = null), this.fail(key, `The ${label} must be more than zero`);
    if (pence > MAX_PENCE) return (this.data[key + "Pence"] = null), this.fail(key, `The ${label} must be £1,000,000 or less`);
    this.data[key + "Pence"] = pence;
  }
  phone(key) {
    const v = str(this.raw[key]);
    if (v.length > 40) return (this.data[key] = v.slice(0, 40)), this.fail(key, "Telephone number is too long");
    if (!PHONE_RE.test(v)) return (this.data[key] = v), this.fail(key, "Enter a valid telephone number");
    this.data[key] = v;
  }
  email(key, { required }) {
    const v = str(this.raw[key]).toLowerCase();
    if (!v) return (this.data[key] = ""), required ? this.fail(key, required) : undefined;
    if (v.length > 200 || !EMAIL_RE.test(v)) return (this.data[key] = v), this.fail(key, "Enter a valid email address");
    this.data[key] = v;
  }
  result() {
    return { data: this.data, fields: this.fields, ok: Object.keys(this.fields).length === 0 };
  }
}

const uniqueDates = (v, max) =>
  Array.isArray(v) ? [...new Set(v.filter(isDateString))].slice(0, max) : [];

const uuidList = (v, max) =>
  Array.isArray(v) ? [...new Set(v.filter(isUuid))].slice(0, max) : [];

// ───────────────────────────── Payment request ─────────────────────────────

export function validateRequest(raw) {
  const c = new Check(raw);

  c.uuid("id", { required: "Invalid form. Please reload the page." });

  // Requestor
  c.text("firstName", { max: 100, required: "Enter your first name", label: "First name" });
  c.text("lastName", { max: 100, required: "Enter your last name", label: "Last name" });
  c.email("email", { required: "Enter your email address" });
  c.phone("phone");
  c.uuid("branchId", { required: "Select your church branch" });
  c.uuid("departmentId", {});

  // Venue
  c.uuid("venueId", { required: "Select a venue, or add a new one" });

  // Booking
  c.enum("purpose", PURPOSE_LABELS, "Select the purpose of the booking");
  c.text("purposeOther", { max: 200, label: "Purpose" });
  c.text("eventName", { max: 200, required: "Enter the event or service name", label: "Event or service name" });
  c.date("bookingStartDate", "booking start date");
  c.date("bookingEndDate", "booking end date");
  c.enum("frequency", FREQUENCY_LABELS, "Select how often the booking happens");
  c.text("frequencyOther", { max: 200, label: "Frequency" });
  c.text("additionalInfo", { max: 4000, label: "Additional information" });

  // Invoice and payment
  c.text("invoiceNumber", { max: 80, required: "Enter the invoice number", label: "Invoice number" });
  c.date("invoiceDate", "invoice date");
  c.date("dueDate", "payment due date");
  c.money("invoiceTotal", "invoice total");
  c.money("amountRequested", "amount requested");
  c.enum("paymentType", PAYMENT_TYPE_LABELS, "Select the payment type");
  c.uuid("invoiceDocumentId", { required: "Upload the invoice" });
  c.text("paymentInstructions", { max: 2000, label: "Payment instructions" });
  c.text("additionalComments", { max: 4000, label: "Additional comments" });

  // Lists
  c.data.additionalDates = uniqueDates(raw.additionalDates, 200);
  if (Array.isArray(raw.additionalDates) && raw.additionalDates.length > 200) {
    c.fail("additionalDates", "Too many dates");
  }
  if (Array.isArray(raw.additionalDates) && new Set(raw.additionalDates).size !== raw.additionalDates.length) {
    c.fail("additionalDates", "Each additional date should only be listed once");
  }
  c.data.supportingDocumentIds = uuidList(raw.supportingDocumentIds, 20);
  if (Array.isArray(raw.supportingDocumentIds) && raw.supportingDocumentIds.length > 20) {
    c.fail("supportingDocumentIds", "Up to 20 supporting documents");
  }

  // Cross-field rules
  if (c.data.bookingStartDate && c.data.bookingEndDate && c.data.bookingEndDate < c.data.bookingStartDate) {
    c.fail("bookingEndDate", "The end date can't be before the start date");
  }
  if (c.data.purpose === "OTHER" && !c.data.purposeOther) {
    c.fail("purposeOther", "Describe the purpose of the booking");
  }
  if (c.data.frequency === "OTHER" && !c.data.frequencyOther) {
    c.fail("frequencyOther", "Describe how often the booking happens");
  }
  if (c.data.invoiceTotalPence && c.data.amountRequestedPence && c.data.amountRequestedPence > c.data.invoiceTotalPence) {
    c.fail("amountRequested", "The amount requested can't be more than the invoice total");
  }
  if (raw.declaration !== true) {
    c.fail("declaration", "Please confirm the declaration before submitting");
  }
  c.data.declaration = raw.declaration === true;

  return c.result();
}

// ───────────────────────────── Venue ─────────────────────────────

export function validateVenue(raw) {
  const c = new Check(raw);
  c.text("name", { max: 200, required: "Enter the venue name", label: "Venue name" });
  c.text("addressLine1", { max: 200, required: "Enter the first line of the address", label: "Address" });
  c.text("addressLine2", { max: 200, label: "Address" });
  c.text("townCity", { max: 120, required: "Enter the town or city", label: "Town or city" });
  c.text("countyRegion", { max: 120, label: "County or region" });
  c.text("postcode", { max: 20, label: "Postcode" });
  c.text("contactName", { max: 120, label: "Contact name" });
  c.email("contactEmail", {});
  c.phone("contactPhone");
  c.text("notes", { max: 2000, label: "Notes" });

  const country = str(raw.countryCode).toUpperCase();
  if (!COUNTRIES.some((x) => x.code === country)) c.fail("countryCode", "Select a country");
  c.data.countryCode = country;

  // A bare host is accepted and turned into https://, as on the requisitions form.
  let website = str(raw.website).slice(0, 300);
  if (website) {
    if (!/^https?:\/\//i.test(website)) website = "https://" + website;
    try {
      const u = new URL(website);
      if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname.includes(".")) throw new Error();
    } catch {
      c.fail("website", "Enter a valid web address");
      website = "";
    }
  }
  c.data.website = website;

  if (countryNeedsPostcode(country) && !c.data.postcode) {
    c.fail("postcode", "Enter the postcode");
  } else if (country === "GB" && c.data.postcode && !UK_POSTCODE_RE.test(c.data.postcode)) {
    c.fail("postcode", "Enter a valid UK postcode, e.g. SE1 6SD");
  }
  return c.result();
}

// ───────────────────────────── Approval ─────────────────────────────

/**
 * The amount a reviewer types to approve, in pounds, turned into pence.
 * This has to go through the same parser as every other amount: approving
 * "1800.00" must mean £1,800, not 1,800 pence.
 */
export function validateApproval(raw) {
  const c = new Check(raw);
  c.money("approvedAmount", "amount to approve");
  c.text("note", { max: 2000, label: "Note" });
  return c.result();
}

// ───────────────────────────── Payments ─────────────────────────────

export function validatePayment(raw) {
  const c = new Check(raw);
  c.uuid("requestId", { required: "Invalid form. Please reload the page." });
  c.uuid("idempotencyKey", { required: "Invalid form. Please reload the page." });
  c.date("paymentDate", "payment date");
  c.money("amount", "amount paid");
  c.enum("method", PAYMENT_METHOD_LABELS, "Select the payment method");
  c.text("transactionReference", { max: 100, required: "Enter the transaction reference", label: "Transaction reference" });
  c.uuid("proofDocumentId", {});
  c.text("comments", { max: 2000, label: "Comments" });
  c.data.confirmSharedReference = raw.confirmSharedReference === true;
  return c.result();
}

export function validateCorrection(raw) {
  const c = new Check(raw);
  c.uuid("requestId", { required: "Invalid form. Please reload the page." });
  c.uuid("originalPaymentId", { required: "Select the payment to correct" });
  c.uuid("idempotencyKey", { required: "Invalid form. Please reload the page." });
  c.date("effectiveDate", "effective date");
  c.text("reason", { max: 2000, required: "Explain why the correction is needed", label: "Reason" });
  if (c.data.reason && c.data.reason.length < 5) c.fail("reason", "Explain why the correction is needed");

  const type = str(raw.type);
  if (type !== "REVERSAL" && type !== "ADJUSTMENT") c.fail("type", "Choose a reversal or an adjustment");
  c.data.type = type;

  // A reversal takes no amount: it cancels whatever is left of the payment.
  if (type === "ADJUSTMENT") {
    const pence = toSignedPence(raw.amount);
    if (pence === null || pence === 0 || Math.abs(pence) > MAX_PENCE) {
      c.fail("amount", "Enter the adjustment, e.g. -50.00 to reduce or 50.00 to increase");
      c.data.amountPence = null;
    } else {
      c.data.amountPence = pence;
    }
  } else {
    c.data.amountPence = null;
  }
  return c.result();
}

// ───────────────────────────── Small ones ─────────────────────────────

/** A reason the workflow requires (reject, cancel, clear a duplicate flag). */
export function validateReason(raw, { min = 5, message }) {
  const v = str(raw);
  if (v.length < min) return { ok: false, fields: { reason: message }, data: { reason: v } };
  if (v.length > 2000) return { ok: false, fields: { reason: "That's too long (2,000 characters max)." }, data: { reason: v } };
  return { ok: true, fields: {}, data: { reason: v } };
}

export function validateEmailOnly(raw) {
  const c = new Check({ email: raw });
  c.email("email", { required: "Enter your email address" });
  return c.result();
}
