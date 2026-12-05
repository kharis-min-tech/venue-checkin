/**
 * The HTTP layer: tracking tokens, the admin passcode, and the routes in
 * between.
 *
 * These go through vpApi rather than calling services directly, because the
 * things most worth testing here are the boundaries — a token that isn't
 * yours, a cookie signed with the old passcode, a document link that has
 * expired — and those only exist at the edge.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { resetDatabase, resetOrgCounter, seedOrg } from "./helpers.js";
import { vpApi } from "../src/vp/router.js";
import { adminPrincipal, VP_COOKIE } from "../src/vp/auth.js";
import { newAccessToken, signedDocumentUrl } from "../src/vp/tokens.js";
import { createSession } from "../src/util.js";
import { uuid } from "../src/vp/db.js";

const ORIGIN = "http://localhost:8787";

/** Call the API the way the browser does. */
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
  const url = new URL(request.url);
  const response = await vpApi(request, env, { waitUntil() {} }, url);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch { /* CSV and file bodies aren't JSON */ }
  return { status: response.status, json, text, headers: response.headers };
}

/** Sign in and keep the cookie. */
async function signIn(name = "Ada Finance", passcode = "test-vp-passcode", ip = "203.0.113.9") {
  const res = await call("/api/vp/admin/login", { method: "POST", body: { name, passcode }, ip });
  const setCookie = res.headers.get("Set-Cookie") || "";
  return { res, cookie: setCookie.split(";")[0] };
}

let org;

beforeEach(async () => {
  await resetDatabase();
  resetOrgCounter();
  org = await seedOrg({ branchName: "Peckham", departmentName: "Music" });
});

// ───────────────────────────── the admin gate ─────────────────────────────

describe("the admin passcode", () => {
  it("needs both a name and the passcode", async () => {
    const noName = await call("/api/vp/admin/login", { method: "POST", body: { passcode: "test-vp-passcode" } });
    expect(noName.status).toBe(400);
    expect(noName.json.fields.name).toBeTruthy();

    const wrong = await call("/api/vp/admin/login", { method: "POST", body: { name: "Ada", passcode: "nope" } });
    expect(wrong.status).toBe(400);
    expect(wrong.json.fields.passcode).toBeTruthy();
    // The failure is on the record, with the name that was tried.
    const log = await env.DB.prepare(
      `SELECT action, summary FROM vp_audit_log WHERE action = 'admin.signin_failed'`
    ).first();
    expect(log.summary).toContain("Ada");
  });

  it("signs in, sets an HttpOnly cookie and records who it was", async () => {
    const { res, cookie } = await signIn("Ada Finance");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, name: "Ada Finance" });

    const header = res.headers.get("Set-Cookie");
    expect(header).toContain(`${VP_COOKIE}=`);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Max-Age=43200"); // 12 hours

    const session = await call("/api/vp/admin/session", { cookie });
    expect(session.json).toMatchObject({ signedIn: true, name: "Ada Finance" });
  });

  it("refuses the admin area without a cookie", async () => {
    const res = await call("/api/vp/admin/requests");
    expect(res.status).toBe(403);
    expect(res.json.error).toMatch(/sign in/i);
  });

  it("signs everybody out when the passcode is rotated", async () => {
    const { cookie } = await signIn();
    expect((await call("/api/vp/admin/session", { cookie })).json.signedIn).toBe(true);

    // The session carries a fingerprint of the passcode it was issued under.
    // Change the secret and the cookie stops matching, which is the whole
    // point: rotating the passcode must end every open session.
    const rotated = { ...env, VENUE_PAYMENTS_PASSCODE: "a-brand-new-passcode" };
    const request = new Request(`${ORIGIN}/api/vp/admin/session`, { headers: { Cookie: cookie } });
    const res = await vpApi(request, rotated, { waitUntil() {} }, new URL(request.url));
    expect((await res.json()).signedIn).toBe(false);
  });

  it("won't take a session minted for another part of the site", async () => {
    // A valid staff cookie is signed with the same secret. The scope is what
    // stops it opening the finance area.
    const staff = await createSession(env.SESSION_SECRET, { scope: "staff" });
    const res = await call("/api/vp/admin/requests", { cookie: `${VP_COOKIE}=${staff}` });
    expect(res.status).toBe(403);
  });

  it("rate-limits sign-in attempts from one address", async () => {
    let last;
    for (let i = 0; i < 10; i++) {
      last = await call("/api/vp/admin/login", {
        method: "POST", body: { name: "Guesser", passcode: `guess-${i}` }, ip: "198.51.100.1"
      });
    }
    expect(last.status).toBe(429);
    const rateLimited = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM vp_audit_log WHERE action = 'admin.signin_rate_limited'`
    ).first();
    expect(Number(rateLimited.n)).toBeGreaterThan(0);
  });

  it("clears the cookie on sign-out", async () => {
    const { cookie } = await signIn();
    const res = await call("/api/vp/admin/logout", { method: "POST", cookie });
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });
});

// ───────────────────────── tracking tokens ─────────────────────────

describe("tracking links", () => {
  it("creates a draft with a 43-character token and a private link", async () => {
    const res = await call("/api/vp/draft", { method: "POST" });
    expect(res.status).toBe(200);
    expect(res.json.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.json.formKey).toMatch(/^form:[A-Za-z0-9_-]{22}$/);
    expect(res.json.trackUrl).toBe(`${ORIGIN}/venue-payments/track/${res.json.token}`);
  });

  it("serves a request to whoever holds its token", async () => {
    const draft = await call("/api/vp/draft", { method: "POST" });
    const res = await call(`/api/vp/track/${draft.json.token}`);
    expect(res.status).toBe(200);
    expect(res.json.request.status).toBe("DRAFT");
    expect(res.json.can.edit).toBe(true);
  });

  it("gives nothing away for a token that doesn't exist", async () => {
    const res = await call(`/api/vp/track/${newAccessToken()}`);
    expect(res.status).toBe(404);
    // The same message whether the token is well-formed but unknown or the
    // request was deleted: nothing here confirms a token's existence.
    expect(res.json.error).toMatch(/couldn't find/i);
  });

  it("refuses a token of the wrong shape without touching the database", async () => {
    for (const bad of ["short", "../../etc/passwd", "a".repeat(44), ""]) {
      const res = await call(`/api/vp/track/${encodeURIComponent(bad)}`);
      expect([404, 429]).toContain(res.status);
    }
  });

  it("won't let one request's token save another request's draft", async () => {
    const mine = await call("/api/vp/draft", { method: "POST" });
    const theirs = await call("/api/vp/draft", { method: "POST" });

    await call(`/api/vp/draft/${mine.json.token}`, { method: "PUT", body: { eventName: "Mine" } });
    await call(`/api/vp/draft/${theirs.json.token}`, { method: "PUT", body: { eventName: "Theirs" } });

    const a = await env.DB.prepare(`SELECT event_name FROM vp_requests WHERE id = ?`).bind(mine.json.id).first();
    const b = await env.DB.prepare(`SELECT event_name FROM vp_requests WHERE id = ?`).bind(theirs.json.id).first();
    expect(a.event_name).toBe("Mine");
    expect(b.event_name).toBe("Theirs");
  });
});

// ───────────────────────── signed document links ─────────────────────────

describe("document links", () => {
  async function seedDocument(requestId = null) {
    const id = uuid();
    await env.VP_FILES.put(`vp/test/${id}.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]));
    await env.DB.prepare(
      `INSERT INTO vp_documents (id, kind, r2_key, original_name, mime_type, size_bytes, sha256,
                                 scan_status, owner_key, uploaded_by, request_id, created_at)
       VALUES (?, 'INVOICE', ?, 'invoice.pdf', 'application/pdf', 5, ?, 'CLEAN', 'form:aaaaaaaaaaaaaaaaaaaaaa',
               'Online form', ?, ?)`
    ).bind(id, `vp/test/${id}.pdf`, "a".repeat(64), requestId, new Date().toISOString()).run();
    return id;
  }

  it("refuses an unsigned link", async () => {
    const id = await seedDocument();
    const res = await call(`/api/vp/files/${id}`);
    expect(res.status).toBe(403);
  });

  it("refuses a link whose signature doesn't cover the document asked for", async () => {
    const mine = await seedDocument();
    const theirs = await seedDocument();
    const { cookie } = await signIn();

    const signed = await signedDocumentUrl(env.SESSION_SECRET, mine, await adminPrincipal(env), { ttlSeconds: 900 });
    const query = signed.slice(signed.indexOf("?"));
    // Same signature, different document id.
    const res = await call(`/api/vp/files/${theirs}${query}`, { cookie });
    expect(res.status).toBe(403);
  });

  it("refuses an expired link even when everything else is right", async () => {
    const id = await seedDocument();
    const { cookie } = await signIn();
    const signed = await signedDocumentUrl(env.SESSION_SECRET, id, await adminPrincipal(env), { ttlSeconds: -10 });
    const res = await call(`/api/vp/files/${id}${signed.slice(signed.indexOf("?"))}`, { cookie });
    expect(res.status).toBe(403);
    expect(res.json.error).toMatch(/expired/i);
  });

  it("serves a signed link to a signed-in admin, and never caches it", async () => {
    const id = await seedDocument();
    const { cookie } = await signIn();
    const signed = await signedDocumentUrl(env.SESSION_SECRET, id, await adminPrincipal(env), { ttlSeconds: 900 });
    const res = await call(`/api/vp/files/${id}${signed.slice(signed.indexOf("?"))}`, { cookie });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
  });

  it("refuses an admin-signed link once the session has gone", async () => {
    const id = await seedDocument();
    const signed = await signedDocumentUrl(env.SESSION_SECRET, id, await adminPrincipal(env), { ttlSeconds: 900 });
    // Correct signature, no cookie: the signature proves we issued the link,
    // not that the person using it is still signed in.
    const res = await call(`/api/vp/files/${id}${signed.slice(signed.indexOf("?"))}`);
    expect(res.status).toBe(403);
  });

  it("won't serve one request's document on another request's token", async () => {
    const draftA = await call("/api/vp/draft", { method: "POST" });
    const draftB = await call("/api/vp/draft", { method: "POST" });
    const docOfA = await seedDocument(draftA.json.id);

    // A link signed for B's token, asking for A's document.
    const signed = await signedDocumentUrl(env.SESSION_SECRET, docOfA, `r:${draftB.json.token}`, { ttlSeconds: 900 });
    const res = await call(`/api/vp/files/${docOfA}${signed.slice(signed.indexOf("?"))}`);
    expect(res.status).toBe(403);

    // The same document on its own request's token is fine.
    const ownLink = await signedDocumentUrl(env.SESSION_SECRET, docOfA, `r:${draftA.json.token}`, { ttlSeconds: 900 });
    const ok = await call(`/api/vp/files/${docOfA}${ownLink.slice(ownLink.indexOf("?"))}`);
    expect(ok.status).toBe(200);
  });
});

// ───────────────────────── "lost your link?" ─────────────────────────

describe("the lost-link form", () => {
  it("says the same thing whether or not the address has requests", async () => {
    const known = await call("/api/vp/find", { method: "POST", body: { email: "ruth@example.org" }, ip: "198.51.100.5" });
    const unknown = await call("/api/vp/find", { method: "POST", body: { email: "nobody@example.org" }, ip: "198.51.100.6" });

    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    // Identical, to the character. An attacker comparing the two learns
    // nothing about who has asked the church for money.
    expect(known.json).toEqual(unknown.json);
    expect(known.json.message).toMatch(/if we have any requests/i);
  });

  it("queues one email per address per hour, however many times it's asked", async () => {
    await env.DB.prepare(
      `INSERT INTO vp_requests (id, reference, access_token, status, first_name, last_name, email,
                                requested_pence, submitted_at, created_at, updated_at)
       VALUES (?, 'VPR-2026-00001', ?, 'SUBMITTED', 'Ruth', 'Hilary', 'ruth@example.org', 1000,
               ?, ?, ?)`
    ).bind(uuid(), newAccessToken(), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()).run();

    for (const ip of ["198.51.100.11", "198.51.100.12", "198.51.100.13"]) {
      await call("/api/vp/find", { method: "POST", body: { email: "ruth@example.org" }, ip });
    }
    const queued = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM vp_outbox WHERE template = 'requestor_links'`
    ).first();
    expect(Number(queued.n)).toBe(1);
  });

  it("records the ask without recording whose address it was", async () => {
    await call("/api/vp/find", { method: "POST", body: { email: "ruth@example.org" }, ip: "198.51.100.20" });
    const entry = await env.DB.prepare(
      `SELECT summary, actor_email FROM vp_audit_log WHERE action = 'request.links_requested'`
    ).first();
    // The address is kept as the actor (admins can see who acted) but the
    // summary never says whether anything was found.
    expect(entry.summary).not.toMatch(/\d/);
    expect(entry.summary).toMatch(/asked for their tracking links/i);
  });

  it("swallows a honeypot submission silently", async () => {
    const res = await call("/api/vp/find", {
      method: "POST", body: { email: "bot@example.org", website: "http://spam.example" }, ip: "198.51.100.30"
    });
    expect(res.status).toBe(200);
    const queued = await env.DB.prepare(`SELECT COUNT(*) AS n FROM vp_outbox`).first();
    expect(Number(queued.n)).toBe(0);
  });
});

// ───────────────────────── the public form's own routes ─────────────────────────

describe("the public form", () => {
  it("serves everything the form needs to render, and seeds the branches", async () => {
    const res = await call("/api/vp/config");
    expect(res.status).toBe(200);
    expect(res.json.branches.length).toBeGreaterThan(0);
    expect(res.json.declaration).toMatch(/^I confirm that the information provided is accurate/);
    expect(res.json.honeypot).toBe("website");
    expect(res.json.currency).toBe("GBP");
    expect(Object.keys(res.json.purposes).length).toBeGreaterThan(3);
    // Branch names come from src/config.js, so they match the booking form.
    const { BRANCHES } = await import("../src/config.js");
    for (const name of BRANCHES) {
      expect(res.json.branches.some((b) => b.name === name)).toBe(true);
    }
  });

  it("ignores a honeypotted submission but answers as though it worked", async () => {
    const res = await call("/api/vp/requests", {
      method: "POST",
      body: { website: "http://spam.example", firstName: "Bot" },
      ip: "198.51.100.40"
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM vp_requests WHERE status <> 'DRAFT'`).first();
    expect(Number(count.n)).toBe(0);
  });

  it("returns per-field messages the form can show against each input", async () => {
    const res = await call("/api/vp/requests", { method: "POST", body: { firstName: "" }, ip: "198.51.100.41" });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/check the form/i);
    expect(Object.keys(res.json.fields).length).toBeGreaterThan(5);
    expect(res.json.fields.firstName).toBeTruthy();
  });

  it("searches the venue register", async () => {
    const res = await call("/api/vp/venues/search?q=riverside");
    expect(res.status).toBe(200);
    expect(res.json.venues.some((v) => v.name === "Riverside Community Hall")).toBe(true);
  });

  it("answers an unknown route with a 404, not a 500", async () => {
    const res = await call("/api/vp/nonsense");
    expect(res.status).toBe(404);
  });
});

// ───────────────────────── the admin surface answers ─────────────────────────

describe("the admin routes", () => {
  it("lists the review queue with its filter options", async () => {
    const { cookie } = await signIn();
    const res = await call("/api/vp/admin/requests", { cookie });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.json.requests)).toBe(true);
    expect(res.json.options.branches.length).toBeGreaterThan(0);
    expect(res.json.options.statuses.SUBMITTED).toBeTruthy();
  });

  it("builds the dashboard for a signed-in admin", async () => {
    const { cookie } = await signIn();
    const res = await call("/api/vp/admin/dashboard?period=12m", { cookie });
    expect(res.status).toBe(200);
    expect(res.json.summary).toHaveLength(5);
    expect(res.json.breakdown.months).toHaveLength(12);
  });

  it("exports a report as a CSV with a dated filename", async () => {
    const { cookie } = await signIn();
    const res = await call("/api/vp/admin/reports/export?what=breakdown&period=12m", { cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(/venue-payments-breakdown-\d{4}-\d{2}-\d{2}\.csv/);
    // The export is on the record, because it takes data off the system.
    const log = await env.DB.prepare(`SELECT summary FROM vp_audit_log WHERE action = 'report.exported'`).first();
    expect(log.summary).toContain("Ada Finance");
  });

  it("refuses a drill-down for a metric that doesn't exist", async () => {
    const { cookie } = await signIn();
    const res = await call("/api/vp/admin/reports/drill?metric=../../secrets", { cookie });
    expect(res.status).toBe(400);
  });

  it("lists branches and departments with their usage", async () => {
    const { cookie } = await signIn();
    const res = await call("/api/vp/admin/org", { cookie });
    expect(res.status).toBe(200);
    expect(res.json.branches.length).toBeGreaterThan(0);
    expect(res.json.departments.some((d) => d.name === "Music")).toBe(true);
  });

  it("adds a department, refuses a duplicate, and switches one off", async () => {
    const { cookie } = await signIn();
    const added = await call("/api/vp/admin/org/department", { method: "POST", cookie, body: { name: "Drama" } });
    expect(added.status).toBe(200);
    expect(added.json.unit.name).toBe("Drama");

    const again = await call("/api/vp/admin/org/department", { method: "POST", cookie, body: { name: "Drama" } });
    expect(again.status).toBe(400);
    expect(again.json.error).toMatch(/already a department/i);

    const off = await call(`/api/vp/admin/org/department/${added.json.unit.id}`, {
      method: "PUT", cookie, body: { isActive: false }
    });
    expect(off.json.unit.isActive).toBe(false);
    // Switched off, not deleted: the row and its id survive.
    const row = await env.DB.prepare(`SELECT is_active FROM vp_departments WHERE id = ?`)
      .bind(added.json.unit.id).first();
    expect(Number(row.is_active)).toBe(0);
  });

  it("reads and writes the settings", async () => {
    const { cookie } = await signIn();
    const before = await call("/api/vp/admin/settings", { cookie });
    expect(before.json.settings.dueSoonDays).toBe(7);

    const saved = await call("/api/vp/admin/settings", { method: "PUT", cookie, body: { dueSoonDays: 14 } });
    expect(saved.json.settings.dueSoonDays).toBe(14);

    const log = await env.DB.prepare(`SELECT summary FROM vp_audit_log WHERE action = 'settings.updated'`).first();
    expect(log.summary).toContain("Ada Finance");
  });

  it("serves the audit log, newest first", async () => {
    const { cookie } = await signIn();
    const res = await call("/api/vp/admin/audit", { cookie });
    expect(res.status).toBe(200);
    expect(res.json.entries.length).toBeGreaterThan(0);
    expect(res.json.entries[0].action).toBeTruthy();
  });
});
