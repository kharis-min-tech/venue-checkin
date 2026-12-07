/**
 * Serving uploaded documents.
 *
 * R2 is never public. Every document comes through the Worker on a URL that
 * carries an expiry and an HMAC signature over (document id, principal,
 * expiry), so a link is:
 *
 *   - short-lived (15 minutes), and
 *   - tied to one principal: an admin session (`a:`) or one request's tracking
 *     token (`r:`).
 *
 * That means a link pasted into a group chat stops working, and a link from
 * one requestor's email cannot be used to read another requestor's invoice.
 * The signature is checked before the database is touched, so an unsigned
 * guess costs nothing.
 */
import { json } from "../../util.js";
import { match } from "../router.js";
import { ForbiddenError, NotFoundError } from "../errors.js";
import { readAdmin, adminPrincipal } from "../auth.js";
import { verifyDocumentSignature } from "../tokens.js";
import { getDocument, readDocumentBody } from "../documents.js";
import { getRequestByToken } from "../requests.js";

export async function fileRoutes(request, env, url, pathname, method) {
  const p = match("/api/vp/files/:id", pathname);
  if (!p || (method !== "GET" && method !== "HEAD")) return null;

  // Named as signedDocumentUrl writes them, in src/vp/tokens.js.
  const principal = url.searchParams.get("pr") || "";
  const exp = url.searchParams.get("exp") || "";
  const sig = url.searchParams.get("sig") || "";
  const download = url.searchParams.get("dl") === "1";

  const ok = await verifyDocumentSignature(env.SESSION_SECRET, p.id, principal, exp, sig);
  if (!ok) {
    // One message for a bad signature, a tampered principal and an expired
    // link alike: a different message for each would help somebody probe.
    return json({ error: "That link has expired. Please reload the page and try again." }, 403);
  }

  // The signature proves the link was issued by us. It does not prove the
  // person using it is still entitled to it, so the principal is re-checked
  // against the live session or request now.
  if (principal.startsWith("a:")) {
    const admin = await readAdmin(request, env);
    if (!admin) throw new ForbiddenError("Please sign in to the admin area again.");
    // The principal names the role it was issued for. Re-deriving it from the
    // live session means a link issued to one team stops working the moment
    // that team’s passcode is rotated, even if the other team’s has not been.
    if (principal !== (await adminPrincipal(env, admin))) {
      throw new ForbiddenError("That link is no longer valid.");
    }
  } else if (principal.startsWith("r:")) {
    const row = await getRequestByToken(env, principal.slice(2));
    if (!row) throw new ForbiddenError("That link is no longer valid.");
    const doc = await getDocument(env, p.id);
    // Belt and braces: the signature already names this document, but a
    // document must also actually belong to the request the link was issued
    // for.
    if (!doc || doc.request_id !== row.id) throw new ForbiddenError("That link is no longer valid.");
  } else {
    throw new ForbiddenError("That link is no longer valid.");
  }

  const doc = await getDocument(env, p.id);
  if (!doc) throw new NotFoundError("We couldn't find that file.");

  const body = await readDocumentBody(env, doc);
  if (!body) throw new NotFoundError("That file is no longer stored.");

  const filename = String(doc.original_name || "document").replace(/["\\\r\n]/g, "");
  const headers = {
    // The sniffed type from upload, never the browser's claim, and never a
    // type that could execute in the page.
    "Content-Type": doc.mime_type || "application/octet-stream",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${filename}"`,
    "Content-Length": String(doc.size_bytes),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    // An uploaded PDF or image is untrusted content from the open internet.
    // These stop it reaching anything else if a viewer is ever exploitable.
    "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; object-src 'none'; sandbox",
    "Referrer-Policy": "no-referrer"
  };

  if (method === "HEAD") return new Response(null, { headers });
  return new Response(body, { headers });
}
