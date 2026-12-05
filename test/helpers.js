/**
 * Shared test scaffolding: build the `vp_` tables from the one true DDL, seed
 * the minimum an organisation needs, and put a draft request in place.
 *
 * The tables come from src/vp/ddl.js — the same array that generates
 * migrations/003_venue_payments.sql and the schema.sql block — so a test can
 * never pass against a schema the deploy wouldn't have.
 */
import { env } from "cloudflare:test";
import { VP_DDL } from "../src/vp/ddl.js";
import { uuid } from "../src/vp/db.js";
import { nowISO } from "../src/util.js";
import { newAccessToken, newFormKey } from "../src/vp/tokens.js";
import { defaultSettings } from "../src/vp/settings.js";
import { normalizePostcode, normalizeVenueName } from "../src/vp/normalize.js";

const DROP_ORDER = [
  "vp_rate_limits", "vp_counters", "vp_audit_log", "vp_outbox", "vp_documents",
  "vp_ledger", "vp_payments", "vp_status_history", "vp_request_comments",
  "vp_booking_dates", "vp_requests", "vp_invoices", "vp_venue_aliases",
  "vp_venues", "vp_settings", "vp_departments", "vp_branches"
];

const TRIGGERS = [
  "vp_audit_log_no_update", "vp_audit_log_no_delete",
  "vp_payments_no_update", "vp_payments_no_delete",
  "vp_ledger_no_update", "vp_ledger_no_delete",
  "vp_requests_reference_permanent", "vp_requests_no_delete_submitted",
  "vp_requests_no_undraft", "vp_requests_final",
  "vp_requests_paid_via_correction", "vp_requests_valid_transition"
];

/** A clean database with the real schema. */
export async function resetDatabase() {
  for (const trigger of TRIGGERS) {
    await env.DB.prepare(`DROP TRIGGER IF EXISTS ${trigger}`).run();
  }
  for (const table of DROP_ORDER) {
    await env.DB.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  await env.DB.batch(VP_DDL.map((sql) => env.DB.prepare(sql)));
  await clearFiles();
}

/** Empty the R2 bucket, so an uploaded file can't outlive its test. */
export async function clearFiles() {
  let cursor;
  do {
    const page = await env.VP_FILES.list({ cursor, limit: 1000 });
    if (page.objects.length) await env.VP_FILES.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/**
 * A branch, a department and a venue. Called more than once in a test to get
 * a second branch or venue, so the names carry a counter — the schema refuses
 * two active venues with the same name and postcode, which is the point of it.
 */
let orgCounter = 0;

export async function seedOrg({ branchName, departmentName, venueName, postcode } = {}) {
  orgCounter++;
  const at = nowISO();
  const branchId = uuid();
  const departmentId = uuid();
  const venueId = uuid();
  const branch = branchName || `Branch ${orgCounter}`;
  const department = departmentName || `Department ${orgCounter}`;
  const venue = venueName || (orgCounter === 1 ? "Riverside Community Hall" : `Venue ${orgCounter} Hall`);
  const pc = postcode || `SE${orgCounter} 6SD`;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO vp_branches (id, name, created_at) VALUES (?, ?, ?)`).bind(branchId, branch, at),
    env.DB.prepare(`INSERT INTO vp_departments (id, name, created_at) VALUES (?, ?, ?)`).bind(departmentId, department, at),
    env.DB.prepare(
      `INSERT INTO vp_venues
         (id, name, normalized_name, address_line1, town_city, postcode, normalized_postcode,
          country_code, status, created_at, updated_at)
       VALUES (?, ?, ?, '1 River Road', 'London', ?, ?, 'GB', 'ACTIVE', ?, ?)`
    ).bind(venueId, venue, normalizeVenueName(venue), pc, normalizePostcode(pc), at, at)
  ]);
  return { branchId, departmentId, venueId, branchName: branch, venueName: venue };
}

/** Each test file starts its own numbering, so names stay predictable. */
export function resetOrgCounter() {
  orgCounter = 0;
}

/** A draft row plus an uploaded invoice document owned by the same form key. */
export async function seedDraft({ ownerKey = `form:${newFormKey().slice(0, 22)}` } = {}) {
  const at = nowISO();
  const id = uuid();
  const accessToken = newAccessToken();
  const documentId = uuid();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO vp_requests (id, access_token, status, created_at, updated_at) VALUES (?, ?, 'DRAFT', ?, ?)`
    ).bind(id, accessToken, at, at),
    env.DB.prepare(
      `INSERT INTO vp_documents
         (id, kind, r2_key, original_name, mime_type, size_bytes, sha256, scan_status,
          owner_key, uploaded_by, created_at)
       VALUES (?, 'INVOICE', ?, 'invoice.pdf', 'application/pdf', 1024, ?, 'CLEAN', ?, 'Online form', ?)`
    ).bind(documentId, `vp/test/${documentId}.pdf`, documentId.replace(/-/g, "").repeat(2).slice(0, 64), ownerKey, at)
  ]);
  return { id, accessToken, documentId, ownerKey };
}

/** The fields a valid submission needs, overridable per test. */
export function submissionData(org, draft, overrides = {}) {
  return {
    id: draft.id,
    firstName: "Ruth",
    lastName: "Hilary",
    email: "ruth@example.org",
    phone: "020 7000 0000",
    branchId: org.branchId,
    departmentId: org.departmentId,
    venueId: org.venueId,
    purpose: "SUNDAY_SERVICE",
    purposeOther: "",
    eventName: "Sunday service",
    bookingStartDate: "2026-03-01",
    bookingEndDate: "2026-03-01",
    frequency: "WEEKLY",
    frequencyOther: "",
    additionalInfo: "",
    additionalDates: [],
    invoiceNumber: "INV-1001",
    invoiceDate: "2026-02-01",
    dueDate: "2026-02-28",
    invoiceTotalPence: 100000,
    amountRequestedPence: 40000,
    paymentType: "DEPOSIT",
    invoiceDocumentId: draft.documentId,
    supportingDocumentIds: [],
    paymentInstructions: "",
    additionalComments: "",
    declaration: true,
    ...overrides
  };
}

export function ctx(overrides = {}) {
  return {
    settings: { ...defaultSettings(env), notifyFinanceOnSubmit: true },
    request: new Request("http://localhost:8787/api/vp/requests", { headers: { "CF-Connecting-IP": "203.0.113.7" } }),
    base: "http://localhost:8787",
    ...overrides
  };
}

export const admin = (name = "Finance Admin") => ({ name });

export const countOf = async (sql, ...binds) =>
  Number((await env.DB.prepare(sql).bind(...binds).first()).v);

export const ledgerTotal = async (type) =>
  countOf(`SELECT COALESCE(SUM(amount_pence), 0) AS v FROM vp_ledger WHERE type = ?`, type);
