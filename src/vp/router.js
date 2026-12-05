/**
 * The Venue Payments router: everything under /api/vp/.
 *
 * src/index.js hands anything matching that prefix straight here, so the
 * feature adds two lines to the existing router and owns its own routing
 * table. Nothing else about the booking, staff, workers or requisitions
 * routes changes.
 *
 * One error boundary sits here rather than in each handler. The service layer
 * throws typed errors (src/vp/errors.js) and this turns them into the JSON
 * shape the front end already understands from the rest of the repo:
 * `{ error, fields }` with a sensible status.
 */
import { json } from "../util.js";
import {
  ConflictError, DuplicateWarning, ForbiddenError, NotFoundError,
  SharedReferenceWarning, UserError
} from "./errors.js";
import { TransitionError } from "./workflow.js";
import { publicRoutes } from "./api/public.js";
import { adminRoutes } from "./api/admin.js";
import { fileRoutes } from "./api/files.js";

/**
 * Turn whatever went wrong into something a person can act on.
 *
 * Only UserError and friends carry text meant for the public; anything else is
 * logged and answered with a generic message, so an internal detail can never
 * reach a form on the open internet.
 */
export function errorResponse(err) {
  // Most specific first. Every one of these extends UserError, so testing the
  // base class before its subclasses would answer every warning as a plain
  // 400 and strip the very fields the pages need — the duplicate findings,
  // the shared transaction references, the flags that tell a page which
  // "are you sure?" to offer.
  if (err instanceof DuplicateWarning) {
    return json({ error: err.message, duplicate: true, findings: err.findings }, 409);
  }
  if (err instanceof SharedReferenceWarning) {
    return json({ error: err.message, sharedReference: true, references: err.references }, 409);
  }
  if (err instanceof ConflictError) return json({ error: err.message, conflict: true }, 409);
  if (err instanceof NotFoundError) return json({ error: err.message }, 404);
  if (err instanceof ForbiddenError) return json({ error: err.message }, 403);
  // "You can't approve it while it's waiting on the requestor" is an ordinary
  // answer, not a fault: its own message is exactly what the reviewer needs,
  // and 409 lets the page re-read the request and redraw its buttons.
  if (err instanceof TransitionError) {
    return json({ error: err.message, transition: true }, 409);
  }
  if (err instanceof UserError) {
    return json({ error: err.message, fields: err.fields || undefined }, err.status || 400);
  }

  console.error("Venue Payments error:", err && err.stack ? err.stack : err);
  return json({ error: "Something went wrong. Please try again." }, 500);
}

/** A JSON body, or a clear message when it isn't one. */
export async function readJson(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object") throw new Error("not an object");
    return body;
  } catch {
    throw new UserError("We couldn't read that request. Please try again.");
  }
}

/**
 * Match a path against a pattern with :name segments.
 * Returns the captured values, or null when it doesn't match.
 */
export function match(pattern, pathname) {
  const want = pattern.split("/");
  const got = pathname.split("/");
  if (want.length !== got.length) return null;
  const params = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(":")) {
      if (!got[i]) return null;
      params[want[i].slice(1)] = decodeURIComponent(got[i]);
    } else if (want[i] !== got[i]) {
      return null;
    }
  }
  return params;
}

/** Every value in the query string, as a plain object. */
export const queryOf = (url) => Object.fromEntries(url.searchParams);

/**
 * The entry point src/index.js calls.
 * Returns a Response, always — a 404 if nothing matched.
 */
export async function vpApi(request, env, ctx, url) {
  const { pathname } = url;
  const method = request.method;

  try {
    // Documents are served from here, outside the admin gate, because a
    // requestor holding a valid signed link may fetch their own invoice.
    const file = await fileRoutes(request, env, url, pathname, method);
    if (file) return file;

    const admin = await adminRoutes(request, env, ctx, url, pathname, method);
    if (admin) return admin;

    const pub = await publicRoutes(request, env, ctx, url, pathname, method);
    if (pub) return pub;

    return json({ error: "Not found" }, 404);
  } catch (err) {
    return errorResponse(err);
  }
}
