/**
 * The journey a request actually takes, driven through the HTTP layer:
 * form -> review -> information -> approve -> pay -> correct.
 *
 * The service layer is covered in detail elsewhere (vp-money, vp-triggers).
 * What these tests hold in place is the seam between the routes and the
 * services — the half of the feature where a field name, a unit or an error
 * class can be wrong in a way no service test would ever notice. Every
 * assertion here corresponds to something that was once wrong:
 *
 *   - the approve route handed pounds to a function expecting pence, so
 *     "1800.00" approved £18;
 *   - errorResponse tested the UserError base class before its subclasses, so
 *     a duplicate warning arrived as a plain 400 with no findings and the
 *     "send it anyway" flow could never appear;
 *   - a workflow refusal fell through to a 500 "something went wrong";
 *   - the submit route never passed the draft's token, so submitting always
 *     failed;
 *   - the file route passed an R2 object where a stream belonged, serving the
 *     string "[object Object]" in place of the invoice;
 *   - the timeline arrived as five raw tables and left internal notes for the
 *     page to hide.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { resetDatabase, resetOrgCounter, seedOrg } from "./helpers.js";
import { vpApi } from "../src/vp/router.js";

const ORIGIN = "http://localhost:8787";
const PASSCODE = "test-vp-passcode";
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
  const buffer = await response.arrayBuffer();
  const text = new TextDecoder().decode(buffer);
  let json = null;
  try { json = JSON.parse(text); } catch { /* files and CSV aren't JSON */ }
  return { status: response.status, json, text, bytes: new Uint8Array(buffer), headers: response.headers };
}

/**
 * Sign in as one of the two teams. The passcode decides the role — there is
 * nothing on the form that picks it — so signing in as the office means
 * holding the office passcode.
 */
async function signIn(name = "Ada Finance", passcode = PASSCODE) {
  const res = await call("/api/vp/admin/login", {
    method: "POST", body: { name, passcode }, ip: "203.0.113.9"
  });
  return (res.headers.get("Set-Cookie") || "").split(";")[0];
}

const signInOffice = (name = "Joy Office") => signIn(name, OFFICE_PASSCODE);

/** A unique PDF, so the byte-identical-invoice check only fires when we mean it. */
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

/** Everything the public form posts, as the browser posts it: pounds, not pence. */
function formBody(draft, documentId, overrides = {}) {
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
    invoiceNumber: "INV-2027-0001",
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
    declaration: true,
    website: "",
    ...overrides
  };
}

/** A submitted request, with its draft token and the admin cookie. */
async function submitOne(overrides = {}, marker = "one") {
  const draft = (await call("/api/vp/draft", { method: "POST", body: {} })).json;
  const up = await uploadInvoice(draft.formKey, marker);
  const res = await call("/api/vp/requests", {
    method: "POST", body: formBody(draft, up.json.document.id, overrides)
  });
  return { draft, document: up.json.document, res };
}

beforeEach(async () => {
  await resetDatabase();
  resetOrgCounter();
  org = await seedOrg({ branchName: "Peckham", departmentName: "Music" });
});

// ───────────────────────────── the public form ─────────────────────────────

describe("submitting through the form", () => {
  it("takes pounds from the form and stores pence", async () => {
    const { res } = await submitOne();
    expect(res.status).toBe(200);
    expect(res.json.reference).toMatch(/^VPR-\d{4}-\d{5}$/);
    // £2,400 on the form is 240000 pence in the database — not 2400.
    expect(res.json.request.requestedPence).toBe(240000);
    expect(res.json.request.invoiceTotalPence).toBe(240000);
  });

  it("needs the draft's own token, not just its id", async () => {
    const draft = (await call("/api/vp/draft", { method: "POST", body: {} })).json;
    const up = await uploadInvoice(draft.formKey, "no-token");
    const res = await call("/api/vp/requests", {
      method: "POST", body: formBody(draft, up.json.document.id, { token: "x".repeat(43) })
    });
    expect(res.status).toBe(404);
    expect(res.json.error).toMatch(/expired/i);
  });

  it("refuses a file that isn't the kind of file it claims to be", async () => {
    const draft = (await call("/api/vp/draft", { method: "POST", body: {} })).json;
    const form = new FormData();
    // "MZ" — a Windows executable renamed to .pdf.
    form.append("file", new File([new Uint8Array([0x4d, 0x5a, 0x90, 0])], "invoice.pdf", {
      type: "application/pdf"
    }));
    form.append("kind", "INVOICE");
    form.append("ownerKey", draft.formKey);
    const res = await call("/api/vp/uploads", { method: "POST", form });
    expect(res.status).toBe(400);
    expect(res.json.fields.file).toMatch(/doesn't look like a PDF/i);
  });

  it("answers an upload with the document and the checks beside it, not nested", async () => {
    const draft = (await call("/api/vp/draft", { method: "POST", body: {} })).json;
    const res = await uploadInvoice(draft.formKey, "flat");
    expect(res.json.document.id).toBeTruthy();
    expect(res.json.document.name).toBe("invoice.pdf");
    expect(res.json.quarantined).toBe(false);
    // Not { document: { document: … } }.
    expect(res.json.document.document).toBeUndefined();
  });
});

describe("the duplicate warning", () => {
  it("comes back as a 409 carrying the findings, so the form can offer to send it anyway", async () => {
    const first = await submitOne({}, "same-file");
    expect(first.res.status).toBe(200);

    // The same invoice file, byte for byte, on a second request.
    const draft = (await call("/api/vp/draft", { method: "POST", body: {} })).json;
    const up = await uploadInvoice(draft.formKey, "same-file");
    const blocked = await call("/api/vp/requests", {
      method: "POST",
      body: formBody(draft, up.json.document.id, { invoiceNumber: "INV-2027-0002" })
    });

    expect(blocked.status).toBe(409);
    expect(blocked.json.duplicate).toBe(true);
    expect(blocked.json.findings.length).toBeGreaterThan(0);
    expect(blocked.json.findings[0].message).toMatch(/byte-for-byte/i);

    // Confirmed, it goes through — and arrives flagged for a reviewer.
    const confirmed = await call("/api/vp/requests", {
      method: "POST",
      body: formBody(draft, up.json.document.id, { invoiceNumber: "INV-2027-0002", confirmDuplicate: true })
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.json.request.duplicateState).toBe("FLAGGED");
  });
});

// ───────────────────────────── the review journey ─────────────────────────────

describe("review and approval", () => {
  it("approves the amount the reviewer typed, in pounds", async () => {
    const { res } = await submitOne();
    const id = res.json.request.id;
    const cookie = await signIn();

    await call(`/api/vp/admin/requests/${id}/review`, { method: "POST", cookie, body: {} });
    const approved = await call(`/api/vp/admin/requests/${id}/approve`, {
      method: "POST", cookie, body: { approvedAmount: "2,400.00", note: "Approved in full." }
    });

    expect(approved.status).toBe(200);
    expect(approved.json.request.status).toBe("APPROVED");
    // The bug this replaces approved 2400 pence — £24 — on the same input.
    expect(approved.json.request.approvedPence).toBe(240000);
    expect(approved.json.request.outstandingPence).toBe(240000);
  });

  it("refuses to approve more than was asked for, against the right field", async () => {
    const { res } = await submitOne();
    const cookie = await signIn();
    const over = await call(`/api/vp/admin/requests/${res.json.request.id}/approve`, {
      method: "POST", cookie, body: { approvedAmount: "9999.00" }
    });
    expect(over.status).toBe(400);
    expect(over.json.error).toMatch(/£2,400\.00/);
  });

  it("explains a step the workflow doesn't allow instead of failing", async () => {
    const { res } = await submitOne();
    const id = res.json.request.id;
    const cookie = await signIn();

    await call(`/api/vp/admin/requests/${id}/review`, { method: "POST", cookie, body: {} });
    await call(`/api/vp/admin/requests/${id}/information`, {
      method: "POST", cookie, body: { message: "Please send the signed booking confirmation." }
    });

    const early = await call(`/api/vp/admin/requests/${id}/approve`, {
      method: "POST", cookie, body: { approvedAmount: "2400.00" }
    });
    // A 409 with the real reason, not a 500 and "something went wrong".
    expect(early.status).toBe(409);
    expect(early.json.transition).toBe(true);
    expect(early.json.error).toMatch(/information required, so it can't be approved/i);
  });

  it("lets the requestor answer, which sends it back to review", async () => {
    const { draft, res } = await submitOne();
    const id = res.json.request.id;
    const cookie = await signIn();

    await call(`/api/vp/admin/requests/${id}/review`, { method: "POST", cookie, body: {} });
    await call(`/api/vp/admin/requests/${id}/information`, {
      method: "POST", cookie, body: { message: "Please send the booking confirmation." }
    });

    const replied = await call(`/api/vp/track/${draft.token}/respond`, {
      method: "POST", body: { message: "Attached — the venue sent it this morning." }
    });
    expect(replied.status).toBe(200);
    expect(replied.json.request.status).toBe("UNDER_REVIEW");

    // The reply is the reply, not a stringified request body.
    const reply = replied.json.timeline.find((e) => e.kind === "INFO_RESPONSE");
    expect(reply.body).toBe("Attached — the venue sent it this morning.");
  });
});

// ───────────────────────────── paying ─────────────────────────────

describe("paying through the review screen", () => {
  /**
   * Submitted, reviewed, approved by the venues team and handed to the church
   * office — everything that has to be true before a penny can move.
   *
   * `cookie` is the office session, because that is the team these tests are
   * about: payments are the office's job and the venues cookie is refused.
   */
  async function approved() {
    const { draft, res } = await submitOne();
    const id = res.json.request.id;
    const venues = await signIn();
    await call(`/api/vp/admin/requests/${id}/review`, { method: "POST", cookie: venues, body: {} });
    await call(`/api/vp/admin/requests/${id}/approve`, {
      method: "POST", cookie: venues, body: { approvedAmount: "2400.00" }
    });
    await call(`/api/vp/admin/requests/${id}/send-to-office`, {
      method: "POST", cookie: venues, body: {}
    });
    const cookie = await signInOffice();
    return { id, cookie, venues, draft };
  }

  const payment = (over = {}) => ({
    amount: "1000.00",
    paymentDate: "2026-12-05",
    method: "BANK_TRANSFER",
    transactionReference: "FT000111222",
    idempotencyKey: crypto.randomUUID(),
    ...over
  });

  it("records a payment in pounds and leaves the rest outstanding", async () => {
    const { id, cookie } = await approved();
    const paid = await call(`/api/vp/admin/requests/${id}/payments`, {
      method: "POST", cookie, body: payment()
    });
    expect(paid.status).toBe(200);
    expect(paid.json.request.status).toBe("PARTIALLY_PAID");
    expect(paid.json.request.paidPence).toBe(100000);
    expect(paid.json.request.outstandingPence).toBe(140000);
    // The page needs each payment and how much of it is still live.
    expect(paid.json.payments).toHaveLength(1);
    expect(paid.json.payments[0].remainingPence).toBe(100000);
  });

  it("says so rather than paying twice when the same key comes back", async () => {
    const { id, cookie } = await approved();
    const body = payment();
    await call(`/api/vp/admin/requests/${id}/payments`, { method: "POST", cookie, body });
    const again = await call(`/api/vp/admin/requests/${id}/payments`, { method: "POST", cookie, body });

    expect(again.status).toBe(200);
    expect(again.json.alreadyRecorded).toBe(true);
    expect(again.json.request.paidPence).toBe(100000);
  });

  it("reverses a payment without overwriting it", async () => {
    const { id, cookie } = await approved();
    const paid = await call(`/api/vp/admin/requests/${id}/payments`, {
      method: "POST", cookie, body: payment()
    });
    const original = paid.json.payments[0].id;

    const reversed = await call(`/api/vp/admin/requests/${id}/corrections`, {
      method: "POST",
      cookie,
      body: {
        originalPaymentId: original,
        type: "REVERSAL",
        effectiveDate: "2026-12-05",
        reason: "The transfer bounced back from the venue's bank.",
        idempotencyKey: crypto.randomUUID()
      }
    });

    expect(reversed.status).toBe(200);
    expect(reversed.json.request.status).toBe("APPROVED");
    expect(reversed.json.request.paidPence).toBe(0);
    // Both lines survive, and the original now has nothing left to correct.
    expect(reversed.json.payments).toHaveLength(2);
    const still = reversed.json.payments.find((p) => p.id === original);
    expect(still.amountPence).toBe(100000);
    expect(still.remainingPence).toBe(0);
  });
});

// ───────────────────────────── the timeline ─────────────────────────────

describe("the timeline", () => {
  it("is one list of events, and the requestor's copy holds no internal notes", async () => {
    const { draft, res } = await submitOne();
    const id = res.json.request.id;
    const cookie = await signIn();

    await call(`/api/vp/admin/requests/${id}/review`, { method: "POST", cookie, body: {} });
    await call(`/api/vp/admin/requests/${id}/comment`, {
      method: "POST", cookie, body: { body: "Checked against the bank statement.", internal: true }
    });

    const forAdmin = await call(`/api/vp/admin/requests/${id}`, { cookie });
    expect(Array.isArray(forAdmin.json.timeline)).toBe(true);
    expect(forAdmin.json.timeline.some((e) => e.visibility === "INTERNAL")).toBe(true);
    // Every event is dated — a missing timestamp used to sort documents to the
    // top and crash any page that formatted it.
    for (const event of forAdmin.json.timeline) expect(event.at).toBeTruthy();

    const forRequestor = await call(`/api/vp/track/${draft.token}`);
    expect(Array.isArray(forRequestor.json.timeline)).toBe(true);
    expect(forRequestor.json.timeline.some((e) => e.visibility === "INTERNAL")).toBe(false);
    expect(JSON.stringify(forRequestor.json)).not.toContain("bank statement");
  });

  it("doesn't print the same words twice when two tables record them", async () => {
    const { res } = await submitOne();
    const id = res.json.request.id;
    const cookie = await signIn();
    await call(`/api/vp/admin/requests/${id}/review`, { method: "POST", cookie, body: {} });
    await call(`/api/vp/admin/requests/${id}/information`, {
      method: "POST", cookie, body: { message: "Please send the signed booking confirmation." }
    });

    const detail = await call(`/api/vp/admin/requests/${id}`, { cookie });
    const asked = detail.json.timeline.filter((e) =>
      (e.body || "").includes("signed booking confirmation")
    );
    // The status history and the comment both hold the message; the reader
    // sees it once.
    expect(asked).toHaveLength(1);
    expect(asked[0].type).toBe("COMMENT");
  });
});

// ───────────────────────────── documents ─────────────────────────────

describe("serving a document", () => {
  it("returns the file itself, byte for byte", async () => {
    const { draft } = await submitOne({}, "served");
    const track = await call(`/api/vp/track/${draft.token}`);
    const link = track.json.documents[0].url;

    const served = await call(link.replace(ORIGIN, ""));
    expect(served.status).toBe(200);
    expect(served.headers.get("Content-Type")).toBe("application/pdf");
    // Not the 15 bytes of the string "[object Object]".
    expect(served.bytes).toEqual(pdfBytes("served"));
    expect(served.headers.get("Content-Length")).toBe(String(pdfBytes("served").length));
  });

  it("refuses a link whose signature has been altered", async () => {
    const { draft } = await submitOne({}, "tampered");
    const track = await call(`/api/vp/track/${draft.token}`);
    const link = track.json.documents[0].url.replace(ORIGIN, "");

    // Change the first character of the signature to something it is not.
    // Hardcoding "Z" left the signature untouched whenever it already began
    // with Z — about one run in sixty-four for base64url — and the request
    // then succeeded, failing this assertion for the right reason by
    // accident. The tamper has to actually tamper.
    const forged = await call(
      link.replace(/sig=(.)/, (_, first) => `sig=${first === "Z" ? "Y" : "Z"}`)
    );
    expect(forged.status).toBe(403);
  });
});

// ───────────────────────── adding a venue from the form ─────────────────────────

describe("adding a venue", () => {
  it("returns the venue it created, so the form can select it", async () => {
    const res = await call("/api/vp/venues", {
      method: "POST",
      ip: "198.51.100.60",
      body: {
        name: "Deptford Albany", addressLine1: "Douglas Way", townCity: "London",
        postcode: "SE8 4AG", countryCode: "GB"
      }
    });
    expect(res.status).toBe(200);
    expect(res.json.venue.id).toBeTruthy();
    expect(res.json.venue.name).toBe("Deptford Albany");
    expect(res.json.existing).toBe(false);
  });

  it("offers the close matches rather than quietly adding a second record", async () => {
    await call("/api/vp/venues", {
      method: "POST",
      ip: "198.51.100.61",
      body: {
        name: "Catford Broadway Theatre", addressLine1: "Catford Broadway", townCity: "London",
        postcode: "SE6 4RU", countryCode: "GB"
      }
    });
    const near = await call("/api/vp/venues", {
      method: "POST",
      ip: "198.51.100.62",
      body: {
        name: "Broadway Theatre Catford", addressLine1: "Catford Broadway", townCity: "London",
        postcode: "SE6 4RU", countryCode: "GB"
      }
    });
    expect(near.status).toBe(409);
    expect(near.json.needsConfirmation).toBe(true);
    expect(near.json.duplicates.length).toBeGreaterThan(0);
    expect(near.json.duplicates[0].name).toBe("Catford Broadway Theatre");
    expect(near.json.duplicates[0].score).toBeGreaterThan(0);
  });
});

// ───────────────────────────── the outbox the page shows ─────────────────────────────

describe("the outbox", () => {
  it("names its fields the way every other view does", async () => {
    await submitOne();
    const cookie = await signIn();
    const res = await call("/api/vp/admin/outbox?limit=10", { cookie });

    expect(res.status).toBe(200);
    expect(res.json.emails.length).toBeGreaterThan(0);
    const email = res.json.emails[0];
    expect(email.toEmail).toBeTruthy();
    expect(email.createdAt).toBeTruthy();
    expect(email.to_email).toBeUndefined();
    expect(res.json.statuses.PENDING).toBe("Queued");
  });
});
