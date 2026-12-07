/**
 * The admin side of Venue Payments: everything under /api/vp/admin/.
 *
 * The gate is one place, at the top of this file: sign-in, sign-out and the
 * session check are open, and every other route goes through requireAdmin
 * first. A route added below the gate is protected by construction, which is
 * the point of ordering it this way rather than per-route checks.
 *
 * There are no accounts, so the admin's typed name is what gets recorded
 * against every review, approval, payment and correction. That name, not a
 * user id, is the accountability record.
 */
import { json } from "../../util.js";
import { match, queryOf, readJson } from "../router.js";
import { ForbiddenError, NotFoundError, UserError } from "../errors.js";
import {
  ROLE_ACTIONS, ROLE_LABELS, adminCookie, adminPrincipal, blocksSelfApproval,
  requireAction, requireAdmin, signIn, signOutStatement
} from "../auth.js";
import { defaultSettings, getSettings, prepareSettingsUpdate, settingsStatements, settingFields } from "../settings.js";
import { audit, adminActor } from "../audit.js";
import { baseUrl } from "../links.js";
import { signedDocumentUrl } from "../tokens.js";
import { all, first, uuid } from "../db.js";
import { nowISO } from "../../util.js";
import {
  DOCUMENT_KIND_LABELS, OUTBOX_STATUS_LABELS, PAYMENT_KIND_LABELS,
  PAYMENT_METHOD_LABELS, REQUEST_STATUS_LABELS
} from "../labels.js";
import {
  addComment, approveRequest, cancelRequest, clearDuplicateFlag, getRequestById,
  LIST_DATE_FIELDS, LIST_SORTS, listRequests, rejectRequest, requestInformation,
  requestTimeline, requestView, returnToVenues, sendToOffice, startReview,
  timelineEvents
} from "../requests.js";
import { listAllPayments, listPayments, recordCorrection, recordPayment } from "../payments.js";
import {
  addAlias, createVenue, findDuplicateVenues, getAliases, getVenue, listVenues,
  mergeVenues, removeAlias, searchVenues, setVenueStatus, updateVenue, venueView
} from "../venues.js";
import {
  clearQuarantine, listRequestDocuments, replaceDocument, uploadDocument
} from "../documents.js";
import { listOutbox, retryOutbox } from "../outbox.js";
import {
  createOrgUnit, ensureBranches, listBranches, listDepartments, orgUsage,
  renameOrgUnit, setOrgUnitActive
} from "../org.js";
import {
  validateApproval, validateCorrection, validatePayment, validateReason, validateVenue
} from "../validate.js";
import { reportRoutes } from "./reports.js";
import { auditCsv, csvResponse, paymentsCsv, requestsCsv } from "../reports/csv.js";

/** Context the service layer expects. */
const ctxOf = (env, request, settings) => ({ settings, request, base: baseUrl(env, request) });

/** Sign a document link for this admin session. */
const adminDocLinks = async (env, admin, docs, { ttlSeconds = 900 } = {}) => {
  const principal = await adminPrincipal(env, admin);
  return Promise.all(
    docs.map(async (doc) => ({
      ...doc,
      kindLabel: DOCUMENT_KIND_LABELS[doc.kind] || doc.kind,
      url: await signedDocumentUrl(env.SESSION_SECRET, doc.id, principal, { ttlSeconds }),
      downloadUrl: await signedDocumentUrl(env.SESSION_SECRET, doc.id, principal, { ttlSeconds, download: true })
    }))
  );
};

/** One request, in full, as the review screen needs it. */
async function requestDetail(env, request, row, settings, admin) {
  const [timeline, documents] = await Promise.all([
    requestTimeline(env, row.id),
    listRequestDocuments(env, row.id, { includeSuperseded: true })
  ]);
  const view = requestView(row, { dueSoonDays: settings.dueSoonDays });
  return {
    request: view,
    // The reviewer sees everything, internal notes included.
    timeline: timelineEvents(timeline, { internal: true }),
    // Each payment with how much of it is still live after corrections, so the
    // correction form can offer only what there is left to correct.
    payments: timeline.payments.length ? await listPayments(env, row.id) : [],
    documents: await adminDocLinks(env, admin, documents),
    // What the duplicate check found when this was submitted, so the reviewer
    // sees the same evidence that caused the flag.
    duplicateFindings: view.duplicateReasons,
    selfApproval: blocksSelfApproval(settings, admin, row)
  };
}

/** Fetch a request or say plainly that it has gone. */
async function needRequest(env, id) {
  const row = await getRequestById(env, id);
  if (!row) throw new NotFoundError("We couldn't find that request.");
  return row;
}

export async function adminRoutes(request, env, ctx, url, pathname, method) {
  if (!pathname.startsWith("/api/vp/admin/")) return null;
  let p;

  // ───────────────────────── the gate ─────────────────────────

  if (pathname === "/api/vp/admin/login" && method === "POST") {
    const body = await readJson(request);
    const { token, name, role, roleLabel, can } = await signIn(request, env, body);
    await ensureBranches(env);
    // The passcode decided the role; the page is told which one it got so it
    // can say so on screen. Nobody chooses a team at sign-in.
    return json({ ok: true, name, role, roleLabel, can }, 200, { "Set-Cookie": adminCookie(token, url) });
  }

  if (pathname === "/api/vp/admin/logout" && method === "POST") {
    // Signing out is allowed even with a dead session: there is nothing to
    // gain by refusing, and a stale cookie should always be clearable.
    const admin = await requireAdmin(request, env).catch(() => null);
    if (admin) await env.DB.batch([signOutStatement(env, admin, request)]);
    return json({ ok: true }, 200, { "Set-Cookie": adminCookie("", url, 0) });
  }

  if (pathname === "/api/vp/admin/session" && method === "GET") {
    const admin = await requireAdmin(request, env).catch(() => null);
    if (!admin) return json({ signedIn: false }, 200);
    return json({
      signedIn: true,
      name: admin.name,
      role: admin.role,
      roleLabel: admin.roleLabel,
      // What this team may do. The admin page draws its buttons from exactly
      // this list and the API checks the same list before acting, so a button
      // can never offer something the server would refuse.
      can: admin.can,
      expiresAt: admin.expiresAt,
      // The enums the review screen builds dropdowns from. Sent rather than
      // hardcoded in the page, so the options can only ever be ones the
      // validator and the database CHECK constraints accept.
      labels: {
        paymentMethods: PAYMENT_METHOD_LABELS,
        documentKinds: DOCUMENT_KIND_LABELS,
        statuses: REQUEST_STATUS_LABELS
      }
    });
  }

  // Everything past this line needs a signed-in admin.
  const admin = await requireAdmin(request, env);
  const settings = await getSettings(env);
  const context = ctxOf(env, request, settings);

  // ── reports and the dashboard live in their own module ──
  const report = await reportRoutes(request, env, url, pathname, method, { admin, settings });
  if (report) return report;

  // ───────────────────────── the review queue ─────────────────────────

  if (pathname === "/api/vp/admin/requests" && method === "GET") {
    const q = queryOf(url);
    const filters = {
      // Several statuses at once: ?status=SUBMITTED&status=UNDER_REVIEW, or
      // one comma-separated value, which is what the admin page's chips send.
      status: String(q.status || "").split(",").map((s) => s.trim()).filter(Boolean),
      branchId: q.branchId || "",
      venueId: q.venueId || "",
      query: q.q || "",
      from: q.from || "",
      to: q.to || "",
      dateField: LIST_DATE_FIELDS.includes(q.dateField) ? q.dateField : "submitted",
      sort: LIST_SORTS.includes(q.sort) ? q.sort : "submitted_desc",
      dueState: ["OVERDUE", "DUE_SOON"].includes(q.due) ? q.due : "",
      duplicatesOnly: q.flagged === "1",
      stage: String(q.stage || ""),
      limit: Math.min(500, Math.max(1, Number(q.limit) || 50)),
      offset: Math.max(0, Number(q.offset) || 0),
      dueSoonDays: settings.dueSoonDays
    };

    if (q.format === "csv") {
      const everything = await listRequests(env, { ...filters, limit: 5000, offset: 0 });
      await audit(env, {
        actor: adminActor(admin, request),
        action: "requests.exported",
        entityType: "payment_request",
        summary: `${admin.name} exported ${everything.requests.length} request(s) to CSV`
      });
      return csvResponse(
        requestsCsv(everything.requests, {
          filters: { status: filters.status.join(" "), from: filters.from, to: filters.to }
        }),
        "venue-payments-requests"
      );
    }

    const result = await listRequests(env, filters);
    return json({
      ...result,
      filters,
      options: {
        statuses: REQUEST_STATUS_LABELS,
        dateFields: LIST_DATE_FIELDS,
        sorts: LIST_SORTS,
        branches: await listBranches(env),
        departments: await listDepartments(env)
      }
    });
  }

  if ((p = match("/api/vp/admin/requests/:id", pathname)) && method === "GET") {
    const row = await needRequest(env, p.id);
    return json(await requestDetail(env, request, row, settings, admin));
  }

  if ((p = match("/api/vp/admin/requests/:id/review", pathname)) && method === "POST") {
    requireAction(admin, "review");
    const row = await needRequest(env, p.id);
    await startReview(env, row, admin, context);
    return json({ ok: true, ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin)) });
  }

  if ((p = match("/api/vp/admin/requests/:id/information", pathname)) && method === "POST") {
    requireAction(admin, "information");
    const body = await readJson(request);
    const { data, fields } = validateReason(body.message, {
      min: 10,
      message: "Say what information is needed, so the requestor knows what to send."
    });
    if (Object.keys(fields).length) throw new UserError("Please check the message.", { message: fields.reason });
    const row = await needRequest(env, p.id);
    await requestInformation(env, row, data.reason, admin, context);
    return json({ ok: true, ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin)) });
  }

  if ((p = match("/api/vp/admin/requests/:id/approve", pathname)) && method === "POST") {
    requireAction(admin, "approve");
    const body = await readJson(request);
    // The reviewer types pounds; approveRequest works in pence. Parsing it
    // here, with the same parser the form uses, is what keeps "1800.00" worth
    // £1,800 rather than £18.
    const { data, fields } = validateApproval(body);
    if (Object.keys(fields).length) throw new UserError("Please check the amount.", fields);
    const row = await needRequest(env, p.id);
    await approveRequest(
      env, row,
      { approvedPence: data.approvedAmountPence, note: data.note },
      admin, context
    );
    return json({ ok: true, ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin)) });
  }

  if ((p = match("/api/vp/admin/requests/:id/reject", pathname)) && method === "POST") {
    requireAction(admin, "reject");
    const body = await readJson(request);
    const { data, fields } = validateReason(body.reason, {
      min: 10,
      message: "Give the reason for rejecting this request. The requestor is told what it says."
    });
    if (Object.keys(fields).length) throw new UserError("Please give a reason.", fields);
    const row = await needRequest(env, p.id);
    await rejectRequest(env, row, data.reason, admin, context);
    return json({ ok: true, ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin)) });
  }

  if ((p = match("/api/vp/admin/requests/:id/cancel", pathname)) && method === "POST") {
    requireAction(admin, "cancel");
    const body = await readJson(request);
    const { data, fields } = validateReason(body.reason, {
      min: 5, message: "Give the reason for cancelling this request."
    });
    if (Object.keys(fields).length) throw new UserError("Please give a reason.", fields);
    const row = await needRequest(env, p.id);
    await cancelRequest(env, row, data.reason, { ...context, admin });
    return json({ ok: true, ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin)) });
  }

  // The venues team hand an approved request to the church office. No reason
  // is required — approving it was the decision; this is only the handover —
  // but a note is carried through to the office email if one is given.
  if ((p = match("/api/vp/admin/requests/:id/send-to-office", pathname)) && method === "POST") {
    requireAction(admin, "send_to_office");
    const body = await readJson(request);
    const row = await needRequest(env, p.id);
    await sendToOffice(env, row, body.note, admin, context);
    return json({ ok: true, ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin)) });
  }

  // The church office send one back. A reason IS required: the venues team
  // have to know what to fix, and it is the first thing they are shown.
  if ((p = match("/api/vp/admin/requests/:id/return-to-venues", pathname)) && method === "POST") {
    requireAction(admin, "return_to_venues");
    const body = await readJson(request);
    const { data, fields } = validateReason(body.reason, {
      min: 5, message: "Say why you're sending it back, so the venues team know what to fix."
    });
    if (Object.keys(fields).length) throw new UserError("Please give a reason.", fields);
    const row = await needRequest(env, p.id);
    await returnToVenues(env, row, data.reason, admin, context);
    return json({ ok: true, ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin)) });
  }

  if ((p = match("/api/vp/admin/requests/:id/duplicate", pathname)) && method === "POST") {
    requireAction(admin, "approve");
    const body = await readJson(request);
    const { data, fields } = validateReason(body.reason, {
      min: 10,
      message: "Record why this isn't a duplicate, so the next person doesn't have to work it out again."
    });
    if (Object.keys(fields).length) throw new UserError("Please give a reason.", fields);
    const row = await needRequest(env, p.id);
    await clearDuplicateFlag(env, row, data.reason, admin, context);
    return json({ ok: true, ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin)) });
  }

  if ((p = match("/api/vp/admin/requests/:id/comment", pathname)) && method === "POST") {
    const body = await readJson(request);
    const text = String(body.body || "").trim();
    if (text.length < 2) throw new UserError("Please write a note.", { body: "Please write a note." });
    if (text.length > 2000) throw new UserError("That note is too long.", { body: "2,000 characters maximum." });
    const row = await needRequest(env, p.id);
    await addComment(env, row, text, admin, context, { internal: body.internal === true });
    return json({ ok: true, ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin)) });
  }

  // ───────────────────────── money ─────────────────────────

  if ((p = match("/api/vp/admin/requests/:id/payments", pathname)) && method === "POST") {
    requireAction(admin, "payment");
    const body = await readJson(request);
    const { data, fields } = validatePayment({ ...body, requestId: p.id });
    if (Object.keys(fields).length) throw new UserError("Please check the payment details.", fields);
    const row = await needRequest(env, p.id);
    const result = await recordPayment(env, row, data, admin, context);
    return json({
      ok: true,
      // True when this idempotency key had already been used: the page should
      // say "already recorded", not record a second payment.
      alreadyRecorded: result.alreadyRecorded,
      ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin))
    });
  }

  if ((p = match("/api/vp/admin/requests/:id/corrections", pathname)) && method === "POST") {
    requireAction(admin, "correction");
    const body = await readJson(request);
    const { data, fields } = validateCorrection({ ...body, requestId: p.id });
    if (Object.keys(fields).length) throw new UserError("Please check the correction.", fields);
    const row = await needRequest(env, p.id);
    const result = await recordCorrection(env, row, data, admin, context);
    return json({
      ok: true,
      alreadyRecorded: result.alreadyRecorded,
      ...(await requestDetail(env, request, await needRequest(env, p.id), settings, admin))
    });
  }

  if (pathname === "/api/vp/admin/payments" && method === "GET") {
    const q = queryOf(url);
    const filters = {
      from: q.from || "", to: q.to || "", branchId: q.branchId || "",
      method: q.method || "", query: q.q || "",
      limit: Math.min(2000, Math.max(1, Number(q.limit) || 200))
    };
    const rows = await listAllPayments(env, filters);
    if (q.format === "csv") {
      await audit(env, {
        actor: adminActor(admin, request),
        action: "payments.exported",
        entityType: "payment",
        summary: `${admin.name} exported ${rows.length} payment(s) to CSV`
      });
      return csvResponse(paymentsCsv(rows, { filters }), "venue-payments-payments");
    }
    return json({ payments: rows, filters, methods: PAYMENT_METHOD_LABELS, kinds: PAYMENT_KIND_LABELS });
  }

  // ───────────────────────── documents ─────────────────────────

  if ((p = match("/api/vp/admin/requests/:id/documents", pathname)) && method === "POST") {
    let form;
    try {
      form = await request.formData();
    } catch {
      throw new UserError("We couldn't read that upload. Please try again.");
    }
    const file = form.get("file");
    const kind = String(form.get("kind") || "SUPPORTING");
    const replaces = String(form.get("replaces") || "");
    if (!file || typeof file === "string") throw new UserError("Please choose a file to upload.");
    if (!DOCUMENT_KIND_LABELS[kind]) throw new UserError("Unknown document type.");

    const row = await needRequest(env, p.id);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await uploadDocument(
      env,
      {
        bytes, filename: file.name || "upload", kind,
        ownerKey: `admin:${admin.name.slice(0, 22).padEnd(22, "_")}`,
        uploadedBy: admin.name, requestId: row.id
      },
      adminActor(admin, request),
      settings
    );
    if (replaces) await replaceDocument(env, replaces, result.document.id, admin);
    return json({ ok: true, ...result });
  }

  if ((p = match("/api/vp/admin/documents/:id/release", pathname)) && method === "POST") {
    const body = await readJson(request);
    const { data, fields } = validateReason(body.reason, {
      min: 10,
      message: "Record why you're satisfied this file is safe to open."
    });
    if (Object.keys(fields).length) throw new UserError("Please give a reason.", fields);
    await clearQuarantine(env, p.id, admin, data.reason);
    return json({ ok: true });
  }

  // ───────────────────────── the venue register ─────────────────────────

  if (pathname === "/api/vp/admin/venues" && method === "GET") {
    const q = queryOf(url);
    const venues = await listVenues(env, {
      status: q.status || "ACTIVE",
      query: q.q || "",
      limit: Math.min(1000, Math.max(1, Number(q.limit) || 200))
    });
    return json({ venues });
  }

  if (pathname === "/api/vp/admin/venues" && method === "POST") {
    const body = await readJson(request);
    const { data, fields } = validateVenue(body);
    if (Object.keys(fields).length) throw new UserError("Please check the venue details.", fields);
    const result = await createVenue(
      env, data, adminActor(admin, request),
      { confirmNew: body.confirmNew === true, threshold: settings.venueSimilarityThreshold }
    );
    if (result.status === "duplicates") {
      return json({ ok: false, duplicates: result.similar, needsConfirmation: true }, 409);
    }
    return json({ ok: true, venue: result.venue, existing: result.status === "existing" });
  }

  if (pathname === "/api/vp/admin/venues/search" && method === "GET") {
    const q = queryOf(url);
    return json({
      venues: await searchVenues(env, q.q || "", { limit: 20, includeArchived: q.archived === "1" })
    });
  }

  if (pathname === "/api/vp/admin/venues/duplicates" && method === "GET") {
    return json({ pairs: await findDuplicateVenues(env, 0.6) });
  }

  if ((p = match("/api/vp/admin/venues/:id", pathname)) && method === "GET") {
    const venue = await getVenue(env, p.id);
    if (!venue) throw new NotFoundError("We couldn't find that venue.");
    const [aliases, usage] = await Promise.all([
      getAliases(env, p.id),
      first(
        env,
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(CASE WHEN status NOT IN ('DRAFT','REJECTED','CANCELLED')
                                  THEN COALESCE(approved_pence, requested_pence) ELSE 0 END), 0) AS committed_pence
           FROM vp_requests WHERE venue_id = ? AND status <> 'DRAFT'`,
        p.id
      )
    ]);
    return json({
      venue: venueView(venue),
      aliases,
      usage: { requests: Number(usage.requests), committedPence: Number(usage.committed_pence) }
    });
  }

  if ((p = match("/api/vp/admin/venues/:id", pathname)) && method === "PUT") {
    requireAction(admin, "venues");
    const body = await readJson(request);
    const { data, fields } = validateVenue(body);
    if (Object.keys(fields).length) throw new UserError("Please check the venue details.", fields);
    const venue = await updateVenue(env, p.id, data, admin);
    return json({ ok: true, venue });
  }

  if ((p = match("/api/vp/admin/venues/:id/status", pathname)) && method === "POST") {
    requireAction(admin, "venues");
    const body = await readJson(request);
    const status = String(body.status || "");
    if (status !== "ACTIVE" && status !== "ARCHIVED") {
      throw new UserError("A venue can only be made active or archived here.");
    }
    const venue = await setVenueStatus(env, p.id, status, admin);
    return json({ ok: true, venue });
  }

  if ((p = match("/api/vp/admin/venues/:id/merge", pathname)) && method === "POST") {
    requireAction(admin, "venues");
    const body = await readJson(request);
    const targetId = String(body.targetId || "");
    if (!targetId) throw new UserError("Choose the venue to keep.");
    if (targetId === p.id) throw new UserError("A venue can't be merged into itself.");
    const result = await mergeVenues(env, p.id, targetId, admin);
    return json({ ok: true, ...result });
  }

  if ((p = match("/api/vp/admin/venues/:id/aliases", pathname)) && method === "POST") {
    requireAction(admin, "venues");
    const body = await readJson(request);
    const alias = String(body.alias || "").trim();
    if (alias.length < 2) throw new UserError("Enter the other name this venue is known by.", { alias: "Enter a name." });
    return json({ ok: true, alias: await addAlias(env, p.id, alias, admin) });
  }

  if ((p = match("/api/vp/admin/venues/:id/aliases/:aliasId", pathname)) && method === "DELETE") {
    requireAction(admin, "venues");
    await removeAlias(env, p.id, p.aliasId, admin);
    return json({ ok: true });
  }

  // ───────────────────────── branches and departments ─────────────────────────

  if (pathname === "/api/vp/admin/org" && method === "GET") {
    await ensureBranches(env);
    return json(await orgUsage(env));
  }

  if ((p = match("/api/vp/admin/org/:kind", pathname)) && method === "POST") {
    requireAction(admin, "settings");
    const body = await readJson(request);
    const unit = await createOrgUnit(env, p.kind, body.name, admin, request);
    return json({ ok: true, unit });
  }

  if ((p = match("/api/vp/admin/org/:kind/:id", pathname)) && method === "PUT") {
    requireAction(admin, "settings");
    const body = await readJson(request);
    if (typeof body.isActive === "boolean") {
      return json({ ok: true, unit: await setOrgUnitActive(env, p.kind, p.id, body.isActive, admin, request) });
    }
    return json({ ok: true, unit: await renameOrgUnit(env, p.kind, p.id, body.name, admin, request) });
  }

  // ───────────────────────── settings ─────────────────────────

  if (pathname === "/api/vp/admin/settings" && method === "GET") {
    return json({ settings, defaults: defaultSettings(env), fields: settingFields() });
  }

  if (pathname === "/api/vp/admin/settings" && method === "PUT") {
    // The org routes beside this one were guarded and this was not — which
    // left the church office able to change the venues team email address,
    // and so to point approval notices anywhere they liked.
    requireAction(admin, "settings");
    const body = await readJson(request);
    const { values, fields } = await prepareSettingsUpdate(env, body);
    if (Object.keys(fields).length) throw new UserError("Please check the settings.", fields);

    // Pressing Save without changing anything is a normal thing to do, and it
    // used to be a 500: prepareSettingsUpdate returns only what actually
    // changed, so values was empty, and D1 rejects an empty batch outright.
    // Nothing to write is a success with nothing written — and no audit line,
    // because "changed 0 setting(s)" is noise in a log people have to read.
    if (Object.keys(values).length) {
      await env.DB.batch(settingsStatements(env, values, admin.name));
      await audit(env, {
        actor: adminActor(admin, request),
        action: "settings.updated",
        entityType: "setting",
        summary: `${admin.name} changed ${Object.keys(values).length} setting(s)`,
        after: values
      });
    }
    return json({ ok: true, settings: await getSettings(env) });
  }

  // ───────────────────────── the audit log ─────────────────────────

  if (pathname === "/api/vp/admin/audit" && method === "GET") {
    const q = queryOf(url);
    const where = [];
    const binds = [];
    if (q.action) {
      where.push("action = ?");
      binds.push(q.action);
    }
    if (q.reference) {
      where.push("request_reference = ?");
      binds.push(q.reference);
    }
    if (q.entityId) {
      where.push("entity_id = ?");
      binds.push(q.entityId);
    }
    if (q.from) {
      where.push("created_at >= ?");
      binds.push(`${q.from}T00:00:00.000Z`);
    }
    if (q.to) {
      where.push("created_at <= ?");
      binds.push(`${q.to}T23:59:59.999Z`);
    }
    const limit = Math.min(1000, Math.max(1, Number(q.limit) || 100));
    const rows = await all(
      env,
      `SELECT id, actor_kind, actor_name, actor_email, action, entity_type, entity_id,
              request_reference, summary, before_json, after_json, ip, created_at
         FROM vp_audit_log
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY created_at DESC
        LIMIT ?`,
      ...binds, limit
    );
    const shaped = rows.map((r) => ({
      id: r.id,
      actorKind: r.actor_kind,
      actorName: r.actor_name,
      actorEmail: r.actor_email,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      requestReference: r.request_reference,
      summary: r.summary,
      before: r.before_json ? JSON.parse(r.before_json) : null,
      after: r.after_json ? JSON.parse(r.after_json) : null,
      ip: r.ip,
      createdAt: r.created_at
    }));
    if (q.format === "csv") {
      return csvResponse(auditCsv(shaped, { filters: { from: q.from, to: q.to } }), "venue-payments-audit");
    }
    return json({ entries: shaped });
  }

  // ───────────────────────── the email outbox ─────────────────────────

  if (pathname === "/api/vp/admin/outbox" && method === "GET") {
    const q = queryOf(url);
    const emails = await listOutbox(env, {
      status: q.status || undefined,
      requestId: q.requestId || undefined,
      limit: Math.min(500, Math.max(1, Number(q.limit) || 100))
    });
    return json({ emails, statuses: OUTBOX_STATUS_LABELS });
  }

  if ((p = match("/api/vp/admin/outbox/:id/retry", pathname)) && method === "POST") {
    const retried = await retryOutbox(env, p.id);
    if (!retried) throw new NotFoundError("That email is no longer waiting to be sent.");
    await audit(env, {
      actor: adminActor(admin, request),
      action: "email.retried",
      entityType: "email",
      entityId: p.id,
      summary: `${admin.name} queued an email to be sent again`
    });
    return json({ ok: true });
  }

  return null;
}
