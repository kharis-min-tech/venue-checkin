/**
 * Secrets that are handed out in URLs.
 *
 *  - access tokens: the 256-bit code in a requestor's private tracking link,
 *    /venue-payments/track/<token>. It is how someone with no account follows
 *    their own request, so it must be unguessable and is never shown to
 *    anyone else.
 *  - document links: short-lived HMAC-signed URLs, bound to one principal, so
 *    a leaked link can't be replayed later or used for another file. Ported
 *    from the reference's src/lib/signing.ts.
 */
import { timingSafeEqual } from "../util.js";

const encoder = new TextEncoder();

function b64url(bytes) {
  let s = btoa(String.fromCharCode(...bytes));
  return s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 256 bits of randomness, base64url — 43 characters, as in the reference. */
export function newAccessToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const isAccessToken = (t) => TOKEN_RE.test(String(t ?? ""));

/** A key the open form holds so it can re-attach its own uploads. Not a secret. */
export function newFormKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}
export const FORM_KEY_RE = /^(form|admin):[A-Za-z0-9_-]{22}$/;

async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return b64url(new Uint8Array(sig));
}

export async function sha256Hex(data) {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Who a document link was issued to:
 *   "a:<sessionFingerprint>"  a signed-in admin (the route re-checks the session)
 *   "r:<requestId>"           the holder of that request’s tracking link
 *   "d:<documentId>"          whoever just uploaded that file (preview only)
 *
 * An admin principal carries its team as well — "a:venues:<fingerprint>" — so
 * rotating one team’s passcode invalidates that team’s outstanding links and
 * leaves the other’s alone. Hence the optional second segment.
 */
const PRINCIPAL_RE = /^[ard]:(?:[A-Za-z0-9_-]{1,16}:)?[A-Za-z0-9_-]{8,64}$/;

/** A time-limited document URL. The signature binds it to one principal and expiry. */
export async function signedDocumentUrl(secret, docId, principal, opts = {}) {
  const exp = Math.floor(Date.now() / 1000) + (opts.ttlSeconds ?? 900);
  const sig = await hmacHex(secret, `${docId}.${principal}.${exp}`);
  const dl = opts.download ? "&dl=1" : "";
  return `/api/vp/files/${docId}?pr=${encodeURIComponent(principal)}&exp=${exp}&sig=${sig}${dl}`;
}

export async function verifyDocumentSignature(secret, docId, principal, exp, sig) {
  if (!principal || !PRINCIPAL_RE.test(principal)) return false;
  if (!exp || !sig || !/^\d+$/.test(exp)) return false;
  if (Number(exp) < Math.floor(Date.now() / 1000)) return false;
  return timingSafeEqual(sig, await hmacHex(secret, `${docId}.${principal}.${exp}`));
}
