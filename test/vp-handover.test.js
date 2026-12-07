/**
 * The handover between the two teams.
 *
 * Venue payments are handled by the venues team, who check that the booking
 * is real and set the amount owed, and by the church office, who pay it.
 * Neither can do the other's job, and money cannot move until the venues team
 * have explicitly passed the request over.
 *
 * Three separate things have to hold, and each is tested here rather than
 * assumed from the others:
 *
 *   1. the role gate on the API — the office is refused the approve route and
 *      the venues team is refused the payment route;
 *   2. the stage itself — sending over, sending back, and the fact that
 *      neither touches the status or the money;
 *   3. the database trigger underneath both — a payment written straight to
 *      vp_payments, bypassing every route, is still refused when the request
 *      has not been handed over.
 *
 * (3) matters most. (1) and (2) are policy that a future change could quietly
 * drop; (3) is the floor under it.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { resetDatabase, resetOrgCounter, seedOrg } from "./helpers.js";
import { vpApi } from "../src/vp/router.js";
import { uuid } from "../src/vp/db.js";
import { nowISO } from "../src/util.js";

const ORIGIN = "http://localhost:8787";
const VENUES_PASSCODE = "test-vp-passcode";
const OFFICE_PASSCODE = "test-vp-office-passcode";

async function call(path, { method = "GET", body, cookie, ip = "203.0.113.7", form } = {}) {
  const headers = { "CF-Connecting-IP": ip };
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  if (cookie) headers.Cookie = cookie;
  const request = new Request(`${ORIGIN}${path}`, { method, headers, body: payload });
  const response = await vpApi(request, env, { waitUntil() {} }, new URL(request.url));
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not every response is JSON */ }
  return { status: response.status, json, text, headers: response.headers };
}

/**
 * Sign in as one of the two teams. The passcode decides the role — nothing on
 * the form picks it — so signing in as the office means holding the office
 * passcode and nothing else.
 */
async function signIn(name, passcode) {
  const res = await call("/api/vp/admin/login", {
    method: "POST", body: { name, passcode }, ip: "203.0.113.9"
  });
  return { cookie: (res.headers.get("Set-Cookie") || "").split(";")[0], json: res.json };
}

const venues = () => signIn("Ada Venues", VENUES_PASSCODE);
const office = () => signIn("Joy Office", OFFICE_PASSCODE);

const pdfBytes = (marker) =>
  new TextEncoder().encode(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n% ${marker}\n%%EOF\n`);

async function uploadInvoice(ownerKey, marker) {
  const form = new FormData();
  form.append("file", new File([pdfBytes(marker)], "invoice.pdf", { type: "application/pdf" }));
  form.append("kind", "INVOICE");
  form.append("ownerKey", ownerKey);
  return call("/api/vp/uploads", { method: "POST", form });
}

let org;
let marker = 0;

beforeEach(async () => {
  await resetDatabase();
  resetOrgCounter();
  org = await seedOrg({ branchName: "Peckham", departmentName: "Music" });
});

function formBody(draft, documentId) {
  marker += 1;
  return {
    id: draft.id,
    token: draft.token,
    ownerKey: draft.formKey,
    firstName: "Esther",
    lastName: "Mensah",
    email: "esther.mensah@example.org",
    phone: "020 7946 0042",
    branchId: org.branchId,
    departmentId: org.departmentId,
    venueId: org.venueId,
    purpose: "SPECIAL_CHURCH_EVENT",
    eventName: "Carol service",
    bookingStartDate: "2027-03-01",
    bookingEndDate: "2027-03-01",
    frequency: "ONE_OFF",
    // A different invoice number each time, so the duplicate check doesn't
    // fire on the second request a test submits.
    invoiceNumber: `INV-2027-${String(marker).padStart(4, "0")}`,
    invoiceDate: "2026-12-02",
    dueDate: "2027-01-31",
    invoiceTotal: "2400.00",
    amountRequested: "2400.00",
    paymentType: "FULL_PAYMENT",
    invoiceDocumentId: documentId,
    supportingDocumentIds: [],
    additionalDates: [],
    paymentInstructions: "Bank transfer.",
    additionalComments: "",
    declaration: true
  };
}

async function submitOne() {
  const draft = (await call("/api/vp/draft", { method: "POST", body: {} })).json;
  const up = await uploadInvoice(draft.formKey, `handover-${marker}-${Math.random()}`);
  const res = await call("/api/vp/requests", {
    method: "POST", body: formBody(draft, up.json.document.id)
  });
  return res.json.request.id;
}

/** Submitted, reviewed and approved by the venues team — not yet handed over. */
async function approvedByVenues() {
  const id = await submitOne();
  const { cookie } = await venues();
  await call(`/api/vp/admin/requests/${id}/review`, { method: "POST", cookie, body: {} });
  await call(`/api/vp/admin/requests/${id}/approve`, {
    method: "POST", cookie, body: { approvedAmount: "2400.00" }
  });
  return { id, cookie };
}

const PAYMENT = {
  amount: "1000.00", paymentDate: "2026-12-07", method: "BANK_TRANSFER",
  transactionReference: "FT000111222"
};

// ───────────────────────────── who may do what ─────────────────────────────

describe("the two teams", () => {
  it("tells each team which one it signed in as", async () => {
    const v = await venues();
    const o = await office();
    expect(v.json.role).toBe("venues");
    expect(v.json.roleLabel).toBe("Venues team");
    expect(o.json.role).toBe("office");
    expect(o.json.roleLabel).toBe("Church office");
    // Nobody picks a team on the form. The passcode decides, so there is no
    // dropdown inviting someone to try the other team's.
    expect(v.json.can).toContain("approve");
    expect(v.json.can).not.toContain("payment");
    expect(o.json.can).toContain("payment");
    expect(o.json.can).not.toContain("approve");
  });

  it("refuses the office the venues team's job", async () => {
    const id = await submitOne();
    const { cookie } = await office();
    const res = await call(`/api/vp/admin/requests/${id}/approve`, {
      method: "POST", cookie, body: { approvedAmount: "2400.00" }
    });
    expect(res.status).toBe(403);
    // The refusal says whose job it is, rather than "forbidden".
    expect(res.json.error).toMatch(/venues team/i);
  });

  it("refuses the venues team the office's job", async () => {
    const { id, cookie } = await approvedByVenues();
    await call(`/api/vp/admin/requests/${id}/send-to-office`, { method: "POST", cookie, body: {} });
    const res = await call(`/api/vp/admin/requests/${id}/payments`, {
      method: "POST", cookie, body: { ...PAYMENT, idempotencyKey: uuid() }
    });
    expect(res.status).toBe(403);
    expect(res.json.error).toMatch(/church office/i);
  });

  it("signs out only the team whose passcode was rotated", async () => {
    const { cookie: venuesCookie } = await venues();
    const { cookie: officeCookie } = await office();

    const rotated = { ...env, VENUE_PAYMENTS_OFFICE_PASSCODE: "a-different-office-passcode" };
    const check = async (cookie) => {
      const request = new Request(`${ORIGIN}/api/vp/admin/session`, { headers: { Cookie: cookie } });
      const response = await vpApi(request, rotated, { waitUntil() {} }, new URL(request.url));
      return (await response.json()).signedIn;
    };

    expect(await check(officeCookie)).toBe(false);
    // One secret, one blast radius: the venues team keep working.
    expect(await check(venuesCookie)).toBe(true);
  });
});

// ───────────────────────────── the handover ─────────────────────────────

describe("sending a request to the church office", () => {
  it("moves the stage without touching the status or the money", async () => {
    const { id, cookie } = await approvedByVenues();
    const before = await call(`/api/vp/admin/requests/${id}`, { cookie });
    expect(before.json.request.stage).toBe("VENUES");
    expect(before.json.request.canSendToOffice).toBe(true);

    const sent = await call(`/api/vp/admin/requests/${id}/send-to-office`, {
      method: "POST", cookie, body: { note: "Pay by the 15th." }
    });
    expect(sent.status).toBe(200);

    const after = sent.json.request;
    expect(after.stage).toBe("OFFICE");
    expect(after.stageLabel).toBe("With the church office");
    // The status is untouched: the handover is a stage, not a status, which is
    // what lets it exist at all without rebuilding the table.
    expect(after.status).toBe("APPROVED");
    expect(after.approvedPence).toBe(before.json.request.approvedPence);
    expect(after.paidPence).toBe(0);
    expect(after.sentToOfficeBy).toBe("Ada Venues");
    expect(after.canSendToOffice).toBe(false);
  });

  it("won't send the same request over twice", async () => {
    const { id, cookie } = await approvedByVenues();
    await call(`/api/vp/admin/requests/${id}/send-to-office`, { method: "POST", cookie, body: {} });
    const again = await call(`/api/vp/admin/requests/${id}/send-to-office`, {
      method: "POST", cookie, body: {}
    });
    // Otherwise a second click emails the office about the same money again.
    expect(again.status).toBe(409);
    expect(again.json.error).toMatch(/already gone/i);
  });

  it("won't send one over that hasn't been approved", async () => {
    const id = await submitOne();
    const { cookie } = await venues();
    const res = await call(`/api/vp/admin/requests/${id}/send-to-office`, {
      method: "POST", cookie, body: {}
    });
    expect(res.status).toBe(409);
  });

  it("tells the office and the requestor, each in their own words", async () => {
    const { id, cookie } = await approvedByVenues();
    await call(`/api/vp/admin/requests/${id}/send-to-office`, { method: "POST", cookie, body: {} });

    const queued = await env.DB.prepare(
      `SELECT template, to_email, subject FROM vp_outbox WHERE request_id = ?`
    ).bind(id).all();
    const templates = queued.results.map((r) => r.template);

    expect(templates).toContain("office_ready_for_payment");
    expect(templates).toContain("requestor_sent_to_office");

    const toOffice = queued.results.find((r) => r.template === "office_ready_for_payment");
    const toRequestor = queued.results.find((r) => r.template === "requestor_sent_to_office");
    expect(toRequestor.to_email).toBe("esther.mensah@example.org");
    expect(toOffice.to_email).not.toBe(toRequestor.to_email);
    // "Approved" alone doesn't tell the requestor who has it now.
    expect(toRequestor.subject).toMatch(/church office/i);
  });
});

// ───────────────────────────── sending it back ─────────────────────────────

describe("the office sending one back", () => {
  async function withOffice() {
    const { id, cookie: venuesCookie } = await approvedByVenues();
    await call(`/api/vp/admin/requests/${id}/send-to-office`, {
      method: "POST", cookie: venuesCookie, body: {}
    });
    const { cookie } = await office();
    return { id, cookie, venuesCookie };
  }

  it("returns it to the venues team with a reason, paying nothing", async () => {
    const { id, cookie } = await withOffice();
    const res = await call(`/api/vp/admin/requests/${id}/return-to-venues`, {
      method: "POST", cookie, body: { reason: "The invoice is for a different date to the booking." }
    });
    expect(res.status).toBe(200);

    const r = res.json.request;
    expect(r.stage).toBe("VENUES");
    // Still approved, still owed, nothing paid — sending back is not a
    // rejection and not a cancellation.
    expect(r.status).toBe("APPROVED");
    expect(r.paidPence).toBe(0);
    expect(r.returnedBy).toBe("Joy Office");
    expect(r.returnedReason).toMatch(/different date/);
    expect(r.canSendToOffice).toBe(true);
  });

  it("insists on a reason", async () => {
    const { id, cookie } = await withOffice();
    const res = await call(`/api/vp/admin/requests/${id}/return-to-venues`, {
      method: "POST", cookie, body: { reason: "" }
    });
    // "Sent back" with no explanation makes the venues team guess.
    expect(res.status).toBe(400);
  });

  it("takes the stage back to the venues team, so no pay button is offered", async () => {
    const { id, cookie } = await withOffice();
    const res = await call(`/api/vp/admin/requests/${id}/return-to-venues`, {
      method: "POST", cookie, body: { reason: "Wrong venue on the invoice." }
    });
    // The admin page draws "Record a payment" only when the stage is OFFICE.
    // It briefly didn't check that, so after sending one back the office was
    // still shown a pay button that the database then refused.
    expect(res.json.request.stage).toBe("VENUES");
    expect(res.json.request.canReturnToVenues).toBe(false);
  });

  it("stops the office paying it once it has gone back", async () => {
    const { id, cookie } = await withOffice();
    await call(`/api/vp/admin/requests/${id}/return-to-venues`, {
      method: "POST", cookie, body: { reason: "Wrong venue on the invoice." }
    });
    const paid = await call(`/api/vp/admin/requests/${id}/payments`, {
      method: "POST", cookie, body: { ...PAYMENT, idempotencyKey: uuid() }
    });
    expect(paid.status).toBeGreaterThanOrEqual(400);
  });

  it("won't send back one that has already been part-paid", async () => {
    const { id, cookie } = await withOffice();
    await call(`/api/vp/admin/requests/${id}/payments`, {
      method: "POST", cookie, body: { ...PAYMENT, idempotencyKey: uuid() }
    });
    const res = await call(`/api/vp/admin/requests/${id}/return-to-venues`, {
      method: "POST", cookie, body: { reason: "Changed my mind." }
    });
    // Money has gone out. Handing it back would leave the venues team holding
    // something the office has already partly paid.
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/already been paid|reverse/i);
  });
});

// ───────────────────── the rule underneath the routes ─────────────────────

describe("the database refuses a payment without the handover", () => {
  it("refuses an INSERT written straight to the table", async () => {
    const { id } = await approvedByVenues();
    const insert = env.DB.prepare(
      `INSERT INTO vp_payments
         (id, request_id, kind, amount_pence, currency_code, payment_date, method,
          transaction_reference, recorded_by, recorded_at, idempotency_key)
       VALUES (?, ?, 'PAYMENT', 100000, 'GBP', '2026-12-07', 'BANK_TRANSFER', 'FT1', 'Joy Office', ?, ?)`
    ).bind(uuid(), id, nowISO(), uuid());

    // The role gate lives in the API and a future change could drop it. This
    // is the floor under it: no route involved, and still refused.
    await expect(insert.run()).rejects.toThrow(/church office/i);
  });

  it("allows the same INSERT once it has been handed over", async () => {
    const { id, cookie } = await approvedByVenues();
    await call(`/api/vp/admin/requests/${id}/send-to-office`, { method: "POST", cookie, body: {} });

    const insert = env.DB.prepare(
      `INSERT INTO vp_payments
         (id, request_id, kind, amount_pence, currency_code, payment_date, method,
          transaction_reference, recorded_by, recorded_at, idempotency_key)
       VALUES (?, ?, 'PAYMENT', 100000, 'GBP', '2026-12-07', 'BANK_TRANSFER', 'FT1', 'Joy Office', ?, ?)`
    ).bind(uuid(), id, nowISO(), uuid());
    await expect(insert.run()).resolves.toBeTruthy();
  });

  it("still allows a correction after it has gone back to the venues team", async () => {
    const { id, cookie: venuesCookie } = await approvedByVenues();
    await call(`/api/vp/admin/requests/${id}/send-to-office`, {
      method: "POST", cookie: venuesCookie, body: {}
    });
    const { cookie } = await office();
    await call(`/api/vp/admin/requests/${id}/payments`, {
      method: "POST", cookie, body: { ...PAYMENT, idempotencyKey: uuid() }
    });

    // Clear the handover by hand — a part-paid request can't be sent back
    // through the route, so this is the only way to reach the state.
    await env.DB.prepare(`UPDATE vp_requests SET sent_to_office_at = NULL WHERE id = ?`).bind(id).run();

    // A reversal must name the payment it reverses and give a reason — the
    // CHECK constraint on vp_payments insists, and rightly.
    const original = await env.DB.prepare(
      `SELECT id FROM vp_payments WHERE request_id = ? AND kind = 'PAYMENT'`
    ).bind(id).first();

    const reversal = env.DB.prepare(
      `INSERT INTO vp_payments
         (id, request_id, kind, amount_pence, currency_code, payment_date, method,
          original_payment_id, reason, recorded_by, recorded_at, idempotency_key)
       VALUES (?, ?, 'REVERSAL', -100000, 'GBP', '2026-12-07', 'BANK_TRANSFER',
               ?, 'Paid against the wrong invoice.', 'Joy Office', ?, ?)`
    ).bind(uuid(), id, original.id, nowISO(), uuid());

    // Money that has already gone out must stay correctable whatever the
    // stage says, or a mistaken payment becomes permanent.
    await expect(reversal.run()).resolves.toBeTruthy();
  });
});

// ───────────────────────────── finding the work ─────────────────────────────

describe("each team's queue", () => {
  it("separates what is with the office from what is waiting to go over", async () => {
    const waiting = await approvedByVenues();
    const handedOver = await approvedByVenues();
    await call(`/api/vp/admin/requests/${handedOver.id}/send-to-office`, {
      method: "POST", cookie: handedOver.cookie, body: {}
    });

    const cookie = waiting.cookie;
    const withOffice = await call("/api/vp/admin/requests?stage=OFFICE", { cookie });
    const toHandOver = await call("/api/vp/admin/requests?stage=AWAITING_HANDOVER", { cookie });

    const ids = (res) => res.json.requests.map((r) => r.id);
    expect(ids(withOffice)).toEqual([handedOver.id]);
    // The list nobody owns unless it is named: approved and never passed on,
    // so the requestor is waiting and no one is acting.
    expect(ids(toHandOver)).toEqual([waiting.id]);
  });
});

// ───────────────────────────── the settings form ─────────────────────────────

describe("the settings form", () => {
  it("sends the page every field, so a new setting cannot go missing", async () => {
    const { cookie } = await venues();
    const res = await call("/api/vp/admin/settings", { cookie });

    const keys = res.json.fields.map((f) => f.key);
    // The page builds the form from this list. It used to carry its own copy
    // of the labels, and officeEmail was added to the server without it — so
    // the church office address could not be changed from the UI at all.
    expect(keys).toContain("officeEmail");
    expect(keys).toContain("financeTeamEmail");
    expect(keys).toEqual(Object.keys(res.json.settings));

    // Every field has something to render.
    for (const f of res.json.fields) {
      expect(f.label, `${f.key} has no label`).toBeTruthy();
    }

    const office = res.json.fields.find((f) => f.key === "officeEmail");
    expect(office.label).toBe("Church office email");
  });

  it("takes a save that changes nothing", async () => {
    const { cookie } = await venues();
    const before = await call("/api/vp/admin/settings", { cookie });

    const res = await call("/api/vp/admin/settings", {
      method: "PUT", cookie, body: before.json.settings
    });

    // Pressing Save without editing anything is a normal thing to do. It was
    // a 500: only changed settings are written, so the batch was empty, and
    // D1 rejects an empty batch.
    expect(res.status).toBe(200);
    expect(res.json.settings).toEqual(before.json.settings);
  });

  it("writes a real change, and records it", async () => {
    const { cookie } = await venues();
    const res = await call("/api/vp/admin/settings", {
      method: "PUT", cookie, body: { officeEmail: "payments@example.org" }
    });
    expect(res.status).toBe(200);
    expect(res.json.settings.officeEmail).toBe("payments@example.org");

    const logged = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM vp_audit_log WHERE action = 'settings.updated'`
    ).first();
    expect(logged.n).toBe(1);
  });

  it("refuses the office, who have no say in the settings", async () => {
    const { cookie } = await office();
    const res = await call("/api/vp/admin/settings", {
      method: "PUT", cookie, body: { officeEmail: "elsewhere@example.org" }
    });
    // The page hides the tab from them; this is the rule behind it.
    expect(res.status).toBe(403);
  });
});
