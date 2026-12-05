/**
 * The Venue Payments admin gate.
 *
 * There are no accounts. Finance sign in with a single shared passcode
 * (the VENUE_PAYMENTS_PASSCODE secret) AND the name they type at sign-in, and
 * that name is recorded against every review, approval, payment and
 * correction they make — so the audit trail still says who did what.
 *
 * The session is a signed, HTTP-only cookie, as in the staff and requisitions
 * areas: the same SESSION_SECRET signing from src/util.js, a separate cookie
 * name (vc_vp) and its own scope ("vp"), so a session minted for one area can
 * never be replayed as another. It carries the typed name and a fingerprint of
 * the passcode, so changing the passcode signs everyone out immediately.
 *
 * Differences from the reference, which has a server-side session table:
 *   - no idle timeout; the cookie is valid for 12 hours, and signing out or
 *     rotating the passcode ends it. There is nowhere to record "last seen"
 *     without a database write on every request.
 *   - bcrypt isn't available in Workers. The passcode is never stored — it is
 *     compared against the secret in constant time.
 */
import { createSession, getCookie, readSession, timingSafeEqual, clean } from "../util.js";
import { audit, auditStatement } from "./audit.js";
import { consume, clientIp } from "./ratelimit.js";
import { sha256Hex } from "./tokens.js";
import { ForbiddenError, UserError } from "./errors.js";

export const VP_COOKIE = "vc_vp";
export const VP_SCOPE = "vp";
export const VP_TTL_MS = 12 * 60 * 60 * 1000;

/** First 16 hex characters of SHA-256(passcode) — enough to detect a change. */
async function passcodeFingerprint(passcode) {
  return (await sha256Hex(String(passcode ?? ""))).slice(0, 16);
}

/**
 * The signed-in admin, or null. Checked on every /api/vp/admin/* request.
 * A session signed with the old passcode fails the fingerprint check and is
 * treated as signed out.
 */
export async function readAdmin(request, env) {
  if (!env.SESSION_SECRET || !env.VENUE_PAYMENTS_PASSCODE) return null;
  const claims = await readSession(env.SESSION_SECRET, getCookie(request, VP_COOKIE));
  if (!claims || claims.scope !== VP_SCOPE || !claims.name) return null;
  if (claims.pc !== (await passcodeFingerprint(env.VENUE_PAYMENTS_PASSCODE))) return null;
  return { name: claims.name, expiresAt: new Date(claims.exp).toISOString() };
}

export async function requireAdmin(request, env) {
  const admin = await readAdmin(request, env);
  if (!admin) throw new ForbiddenError("Please sign in to the Venue Payments admin area.");
  return admin;
}

/**
 * Check a sign-in. Returns { token, name } on success. Both outcomes are
 * rate-limited per IP and written to the audit log.
 */
export async function signIn(request, env, body) {
  const ip = clientIp(request);
  const gate = await consume(env, "admin_login", ip);
  if (!gate.allowed) {
    await audit(env, {
      actor: { kind: "system" }, action: "admin.signin_rate_limited",
      entityType: "session", summary: "Sign-in attempts rate-limited", request
    });
    const err = new UserError(gate.message);
    err.status = 429;
    err.retryAfterSeconds = gate.retryAfterSeconds;
    throw err;
  }

  const name = clean(body && body.name, 80);
  const passcode = String((body && body.passcode) || "");
  const fields = {};
  if (name.length < 2) fields.name = "Enter your name";
  if (!passcode) fields.passcode = "Enter the passcode";
  if (Object.keys(fields).length) throw new UserError("Please check the form.", fields);

  if (!env.VENUE_PAYMENTS_PASSCODE) {
    throw new UserError("The Venue Payments admin area isn't configured yet. Set VENUE_PAYMENTS_PASSCODE.");
  }
  if (!timingSafeEqual(passcode, env.VENUE_PAYMENTS_PASSCODE)) {
    await audit(env, {
      actor: { kind: "system" }, action: "admin.signin_failed",
      entityType: "session", summary: `Failed sign-in as “${name}”`, request
    });
    throw new UserError("That passcode isn't right.", { passcode: "That passcode isn't right" });
  }

  const token = await createSession(env.SESSION_SECRET, {
    ttlMs: VP_TTL_MS,
    scope: VP_SCOPE,
    extra: { name, pc: await passcodeFingerprint(env.VENUE_PAYMENTS_PASSCODE) }
  });
  await audit(env, {
    actor: { kind: "admin", name }, action: "admin.signin",
    entityType: "session", summary: `${name} signed in`, request
  });
  return { token, name };
}

export function signOutStatement(env, admin, request) {
  return auditStatement(env, {
    actor: { kind: "admin", name: admin.name }, action: "admin.signout",
    entityType: "session", summary: `${admin.name} signed out`, request
  });
}

/**
 * Nobody approves their own request. Compared on the typed name, which is all
 * there is without accounts — so it is advisory, and finance can switch it off
 * in settings for a small team where one person does both.
 */
export function blocksSelfApproval(settings, admin, requestRow) {
  if (settings.allowSelfApproval) return false;
  const submitted = `${requestRow.first_name || ""} ${requestRow.last_name || ""}`.trim().toLowerCase();
  return submitted !== "" && submitted === String(admin.name || "").trim().toLowerCase();
}

/** The cookie string. Secure only over https, so local http dev still works. */
export function adminCookie(token, url, maxAgeSeconds = VP_TTL_MS / 1000) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${VP_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

/**
 * The principal a document link is signed for when an admin opens it.
 *
 * The passcode fingerprint, so rotating VENUE_PAYMENTS_PASSCODE invalidates
 * every outstanding document link as well as every open session — one secret,
 * one blast radius. files.js re-checks the session on top of this, so the
 * principal identifies the kind of holder rather than standing in for a login.
 */
export async function adminPrincipal(env) {
  return `a:${await passcodeFingerprint(env.VENUE_PAYMENTS_PASSCODE)}`;
}
