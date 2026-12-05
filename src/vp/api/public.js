/**
 * The public side of Venue Payments: no accounts, no passwords.
 *
 * A requestor's authority to see or change a request is the 256-bit token in
 * their private tracking link. Nothing here accepts a request id from the
 * browser as proof of anything — every route that touches one request looks it
 * up BY TOKEN, so guessing an id gets you nowhere.
 *
 * Every write route is rate-limited by IP, and the form carries a honeypot
 * field that a person never sees and a bot usually fills in.
 */
import { json } from "../../util.js";
import { match, queryOf, readJson } from "../router.js";
import { ForbiddenError, NotFoundError, UserError } from "../errors.js";
import { consume, clientIp } from "../ratelimit.js";
import { isAccessToken, newAccessToken, newFormKey, signedDocumentUrl } from "../tokens.js";
import { baseUrl, findUrl, trackUrl } from "../links.js";
import { getSettings } from "../settings.js";
import { ensureBranches, listBranches, listDepartments } from "../org.js";
import {
  COUNTRIES, countryNeedsPostcode
} from "../countries.js";
import {
  DOCUMENT_KIND_LABELS, FREQUENCY_LABELS, PAYMENT_TYPE_LABELS, PURPOSE_LABELS,
  REQUEST_STATUS_LABELS
} from "../labels.js";
import { createVenue, searchVenues } from "../venues.js";
import { validateEmailOnly, validateReason, validateRequest, validateVenue } from "../validate.js";
import {
  createDraft, getRequestByToken, requestTimeline, requestView, requestorCancel, timelineEvents,
  requestorUpdate, requestsForEmail, respondToInformation, saveDraft, submitRequest
} from "../requests.js";
import { ALLOWED_DESCRIPTION, discardUnattached, listRequestDocuments, uploadDocument } from "../documents.js";
import { REQUESTOR_CANCELLABLE, REQUESTOR_EDITABLE } from "../workflow.js";
import { queueStatement } from "../outbox.js";
import { audit, requestorActor } from "../audit.js";
import { uuid } from "../db.js";

/** The exact words the requestor ticks. Kept here so one place owns them. */
export const DECLARATION =
  "I confirm that the information provided is accurate, the attached invoice relates to " +
  "an authorised venue booking, and this payment has not already been requested or made.";

/**
 * The honeypot. A field labelled for a website address, hidden from people and
 * left empty by them; a bot filling in every input gives itself away. We answer
 * as though the submission worked, so the bot has nothing to learn from.
 */
const HONEYPOT = "website";
const trapped = (body) => typeof body?.[HONEYPOT] === "string" && body[HONEYPOT].trim() !== "";

/** Rate limit, or a clear message saying when to come back. */
async function limit(env, request, name, subject) {
  const result = await consume(env, name, subject || clientIp(request));
  if (!result.allowed) {
    const err = new UserError(result.message);
    err.status = 429;
    err.retryAfterSeconds = result.retryAfterSeconds;
    throw err;
  }
  return result;
}

/** The request as its requestor may see it, with timeline and documents. */
async function trackPayload(env, request, row, settings) {
  const base = baseUrl(env, request);
  const [timeline, documents] = await Promise.all([
    requestTimeline(env, row.id),
    listRequestDocuments(env, row.id)
  ]);
  // Document links are signed for this request's token, so a link copied out
  // of the page stops working when it expires and never works for another
  // request.
  const withLinks = await Promise.all(
    documents.map(async (doc) => ({
      ...doc,
      kindLabel: DOCUMENT_KIND_LABELS[doc.kind] || doc.kind,
      url: await signedDocumentUrl(env.SESSION_SECRET, doc.id, `r:${row.access_token}`, { ttlSeconds: 900 }),
      downloadUrl: await signedDocumentUrl(env.SESSION_SECRET, doc.id, `r:${row.access_token}`, {
        ttlSeconds: 900, download: true
      })
    }))
  );
  const view = requestView(row, { dueSoonDays: settings.dueSoonDays });
  return {
    request: view,
    // Internal notes are dropped here, not in the page: the requestor's copy
    // of the timeline must never contain them in the first place.
    timeline: timelineEvents(timeline, { internal: false }),
    documents: withLinks,
    trackUrl: trackUrl(base, row.access_token),
    can: {
      edit: REQUESTOR_EDITABLE.includes(row.status),
      cancel: REQUESTOR_CANCELLABLE.includes(row.status),
      respond: row.status === "INFORMATION_REQUIRED"
    }
  };
}

/** Look a request up by the token in the link, or refuse. */
async function byToken(env, token) {
  if (!isAccessToken(token)) throw new NotFoundError("That tracking link isn't valid.");
  const row = await getRequestByToken(env, token);
  if (!row) throw new NotFoundError("We couldn't find a request for that link. Please check the link in your email.");
  return row;
}

export async function publicRoutes(request, env, ctx, url, pathname, method) {
  let p;

  // ── what the form needs to render ──
  if (pathname === "/api/vp/config" && method === "GET") {
    await ensureBranches(env);
    const [settings, branches, departments] = await Promise.all([
      getSettings(env), listBranches(env), listDepartments(env)
    ]);
    return json({
      branches, departments,
      purposes: PURPOSE_LABELS,
      frequencies: FREQUENCY_LABELS,
      paymentTypes: PAYMENT_TYPE_LABELS,
      statuses: REQUEST_STATUS_LABELS,
      countries: COUNTRIES.map((c) => ({ code: c.code, name: c.name, postcode: c.postcode === true })),
      declaration: DECLARATION,
      honeypot: HONEYPOT,
      maxUploadMb: settings.maxUploadMb,
      allowedFiles: ALLOWED_DESCRIPTION,
      findUrl: findUrl(baseUrl(env, request)),
      currency: "GBP"
    });
  }

  // ── venue lookup as the requestor types ──
  if (pathname === "/api/vp/venues/search" && method === "GET") {
    const q = queryOf(url);
    const venues = await searchVenues(env, q.q || "", { limit: 12 });
    return json({ venues });
  }

  // ── adding a venue that isn't on the register yet ──
  if (pathname === "/api/vp/venues" && method === "POST") {
    const body = await readJson(request);
    if (trapped(body)) return json({ ok: true, venue: null, duplicates: [] });
    await limit(env, request, "venue_add");

    const settings = await getSettings(env);
    const { data, fields } = validateVenue(body);
    if (Object.keys(fields).length) {
      throw new UserError("Please check the venue details.", fields);
    }
    if (countryNeedsPostcode(data.countryCode) && !data.postcode) {
      throw new UserError("Please check the venue details.", { postcode: "Enter the postcode" });
    }

    const result = await createVenue(
      env, data,
      { kind: "requestor", name: "Online form", request },
      { confirmNew: body.confirmNew === true, threshold: settings.venueSimilarityThreshold }
    );
    if (result.status === "duplicates") {
      // Not an error: the requestor is shown the close matches and chooses
      // either one of them or "no, mine is a different place".
      return json({ ok: false, duplicates: result.similar, needsConfirmation: true }, 409);
    }
    // "existing" means an exact identity match, so that record is used rather
    // than a second one created for the same place.
    return json({ ok: true, venue: result.venue, existing: result.status === "existing" });
  }

  // ── drafts: a place to keep a part-finished form ──
  if (pathname === "/api/vp/draft" && method === "POST") {
    await limit(env, request, "draft");
    const draft = await createDraft(env);
    const base = baseUrl(env, request);
    return json({
      id: draft.id,
      token: draft.accessToken,
      // The form holds this so it can re-attach its own uploads before the
      // request exists. It is not a secret and proves nothing on its own: the
      // tracking token is what grants access to the request.
      formKey: `form:${newFormKey()}`,
      trackUrl: trackUrl(base, draft.accessToken)
    });
  }

  if ((p = match("/api/vp/draft/:token", pathname)) && method === "PUT") {
    await limit(env, request, "draft");
    const body = await readJson(request);
    const row = await byToken(env, p.token);
    if (row.status !== "DRAFT") {
      // Already submitted — saving a stale draft must not undo a submission.
      return json({ ok: false, submitted: true, reference: row.reference });
    }
    const saved = await saveDraft(env, row.id, p.token, body);
    return json({ ok: true, savedAt: saved.savedAt });
  }

  // ── uploads ──
  if (pathname === "/api/vp/uploads" && method === "POST") {
    await limit(env, request, "upload");
    const settings = await getSettings(env);

    let form;
    try {
      form = await request.formData();
    } catch {
      throw new UserError("We couldn't read that upload. Please try again.");
    }
    const file = form.get("file");
    const kind = String(form.get("kind") || "INVOICE");
    const ownerKey = String(form.get("ownerKey") || "");
    if (!file || typeof file === "string") throw new UserError("Please choose a file to upload.");
    if (!DOCUMENT_KIND_LABELS[kind]) throw new UserError("Unknown document type.");
    if (!/^form:[A-Za-z0-9_-]{22}$/.test(ownerKey)) {
      throw new UserError("Please reload the form and try the upload again.");
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await uploadDocument(
      env,
      { bytes, filename: file.name || "upload", kind, ownerKey, uploadedBy: "Online form" },
      { kind: "requestor", name: "Online form", request },
      settings
    );
    // Flattened: the page wants `document` alongside `quarantined` and
    // `duplicateOf`, not a document wrapped inside a document.
    return json({ ok: true, ...result });
  }

  if ((p = match("/api/vp/uploads/:id", pathname)) && method === "DELETE") {
    const body = await readJson(request).catch(() => ({}));
    const ownerKey = String(body.ownerKey || "");
    if (!/^form:[A-Za-z0-9_-]{22}$/.test(ownerKey)) throw new ForbiddenError("That file isn't yours to remove.");
    await discardUnattached(env, p.id, ownerKey);
    return json({ ok: true });
  }

  // ── submitting ──
  if (pathname === "/api/vp/requests" && method === "POST") {
    const body = await readJson(request);
    if (trapped(body)) {
      // Answer like a success, with a token that tracks nothing.
      return json({ ok: true, reference: "VPR-0000-00000", trackUrl: trackUrl(baseUrl(env, request), newAccessToken()) });
    }
    await limit(env, request, "submit");

    const settings = await getSettings(env);
    const { data, fields } = validateRequest(body);
    if (Object.keys(fields).length) throw new UserError("Please check the form.", fields);
    if (body.declaration !== true) {
      throw new UserError("Please confirm the declaration.", { declaration: "Please tick the declaration to continue." });
    }

    const result = await submitRequest(env, { ...data, declaration: true }, {
      settings,
      request,
      base: baseUrl(env, request),
      // The draft's own tracking token, which the page has held since the
      // draft was created. Knowing a draft's id is not enough to submit it:
      // submitRequest matches on id AND token together.
      accessToken: String(body.token || ""),
      ownerKey: String(body.ownerKey || ""),
      confirmDuplicate: body.confirmDuplicate === true
    });
    return json({
      ok: true,
      reference: result.request.reference,
      request: result.request,
      trackUrl: result.trackUrl,
      // What the duplicate check noticed but did not block on — worth telling
      // the requestor, not worth stopping them.
      warnings: result.duplicateFindings || []
    });
  }

  // ── the tracking link ──
  if ((p = match("/api/vp/track/:token", pathname)) && method === "GET") {
    await limit(env, request, "track");
    const settings = await getSettings(env);
    const row = await byToken(env, p.token);
    return json(await trackPayload(env, request, row, settings));
  }

  if ((p = match("/api/vp/track/:token", pathname)) && method === "PUT") {
    await limit(env, request, "draft");
    const body = await readJson(request);
    const settings = await getSettings(env);
    const row = await byToken(env, p.token);
    const { data, fields } = validateRequest(body);
    if (Object.keys(fields).length) throw new UserError("Please check the form.", fields);

    await requestorUpdate(env, row, data, { settings, request, base: baseUrl(env, request) });
    const fresh = await byToken(env, p.token);
    return json({ ok: true, ...(await trackPayload(env, request, fresh, settings)) });
  }

  if ((p = match("/api/vp/track/:token/respond", pathname)) && method === "POST") {
    await limit(env, request, "draft");
    const body = await readJson(request);
    const settings = await getSettings(env);
    const row = await byToken(env, p.token);
    // The reply itself, not the whole JSON body: the service writes this
    // straight into the comment and the status history. Any files the
    // requestor attached were already fixed to this request by the upload
    // route, so there is nothing further to claim here.
    await respondToInformation(env, row, body.message ?? body.body, {
      settings, request, base: baseUrl(env, request)
    });
    const fresh = await byToken(env, p.token);
    return json({ ok: true, ...(await trackPayload(env, request, fresh, settings)) });
  }

  if ((p = match("/api/vp/track/:token/cancel", pathname)) && method === "POST") {
    await limit(env, request, "draft");
    const body = await readJson(request);
    const settings = await getSettings(env);
    const row = await byToken(env, p.token);
    const { data, fields } = validateReason(body.reason, {
      min: 5,
      message: "Please tell us why you're withdrawing this request."
    });
    if (Object.keys(fields).length) throw new UserError("Please give a reason.", fields);

    await requestorCancel(env, row, data.reason, { settings, request, base: baseUrl(env, request) });
    const fresh = await byToken(env, p.token);
    return json({ ok: true, ...(await trackPayload(env, request, fresh, settings)) });
  }

  // ── uploading a document against an existing request ──
  if ((p = match("/api/vp/track/:token/uploads", pathname)) && method === "POST") {
    await limit(env, request, "upload");
    const settings = await getSettings(env);
    const row = await byToken(env, p.token);
    if (!REQUESTOR_EDITABLE.includes(row.status) && row.status !== "INFORMATION_REQUIRED") {
      throw new ForbiddenError("This request can no longer be changed. Please reply to the finance team by email.");
    }

    let form;
    try {
      form = await request.formData();
    } catch {
      throw new UserError("We couldn't read that upload. Please try again.");
    }
    const file = form.get("file");
    const kind = String(form.get("kind") || "SUPPORTING");
    if (!file || typeof file === "string") throw new UserError("Please choose a file to upload.");
    if (!DOCUMENT_KIND_LABELS[kind]) throw new UserError("Unknown document type.");

    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await uploadDocument(
      env,
      {
        bytes, filename: file.name || "upload", kind,
        ownerKey: `form:${row.access_token.slice(0, 22)}`,
        uploadedBy: `${row.first_name} ${row.last_name}`.trim() || "Requestor",
        requestId: row.id
      },
      requestorActor(row.email, request),
      settings
    );
    return json({ ok: true, ...result });
  }

  // ── "lost your link?" ──
  if (pathname === "/api/vp/find" && method === "POST") {
    const body = await readJson(request);
    if (trapped(body)) return json({ ok: true });
    await limit(env, request, "lost_link");

    const { data, fields } = validateEmailOnly(body.email);
    if (Object.keys(fields).length) throw new UserError("Please check the email address.", fields);

    // Per-address limit as well as per-IP, so one address can't be used to
    // post mail at somebody repeatedly from many connections.
    await limit(env, request, "lost_link_email", data.email.toLowerCase());

    const rows = await requestsForEmail(env, data.email);
    if (rows.length) {
      const base = baseUrl(env, request);
      await env.DB.batch([
        queueStatement(env, {
          template: "requestor_links",
          to: data.email,
          toName: rows[0].first_name ? `${rows[0].first_name} ${rows[0].last_name}`.trim() : "",
          requestId: null,
          // One email per address per hour at most, even if the form is
          // submitted repeatedly within that hour.
          eventKey: `links:${data.email.toLowerCase()}:${new Date().toISOString().slice(0, 13)}`,
          payload: {
            email: data.email,
            requests: rows.map((r) => ({
              reference: r.reference,
              status: REQUEST_STATUS_LABELS[r.status] || r.status,
              venueName: r.venue_name || "",
              submittedAt: r.submitted_at,
              trackUrl: trackUrl(base, r.access_token)
            }))
          }
        })
      ]);
    }
    await audit(env, {
      actor: requestorActor(data.email, request),
      action: "request.links_requested",
      entityType: "payment_request",
      entityId: uuid(),
      // Deliberately not recording whether anything was found: the audit log
      // is read by admins, but the count would still be a record of which
      // addresses have requests, and this route exists to not answer that.
      summary: "Somebody asked for their tracking links by email"
    });

    // The same answer either way. Telling the sender whether we hold requests
    // for an address would turn this form into a way of finding out who has
    // asked the church for money.
    return json({
      ok: true,
      message: "If we have any requests for that email address, we've sent the links to it. Please check your inbox, including the spam folder."
    });
  }

  return null;
}
