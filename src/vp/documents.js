/**
 * Uploaded documents. Ported from the reference's src/lib/services/documents.ts,
 * src/lib/storage.ts and its upload/download routes.
 *
 * The bytes live in R2 (the VP_FILES binding); the row in vp_documents is the
 * record of them. Nothing is ever served from the bucket directly — a download
 * goes through the Worker on a short-lived HMAC-signed link bound to one
 * principal (the admin session, or that request's tracking token), so a
 * forwarded link can't be replayed later or pointed at another file.
 *
 * Every file is identified by its bytes, not its name (src/vp/scan.js), kept
 * within the size limit in settings, and hashed with SHA-256 so the same
 * invoice uploaded twice is recognised.
 */
import { nowISO } from "../util.js";
import { all, first, guarded, inList, runBatch, uuid } from "./db.js";
import { auditStatement } from "./audit.js";
import { ALLOWED_DESCRIPTION, inspect } from "./scan.js";
import { sha256Hex, FORM_KEY_RE } from "./tokens.js";
import { DOCUMENT_KIND_LABELS } from "./labels.js";
import { NotFoundError, UserError } from "./errors.js";

export { ALLOWED_DESCRIPTION };

export function documentView(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    kindLabel: DOCUMENT_KIND_LABELS[row.kind] || row.kind,
    name: row.original_name,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    scanStatus: row.scan_status,
    scanDetail: row.scan_detail || null,
    version: Number(row.version),
    isCurrent: Number(row.is_current) === 1,
    uploadedBy: row.uploaded_by,
    createdAt: row.created_at
  };
}

function requireBucket(env) {
  if (!env.VP_FILES) {
    throw new UserError("File uploads aren't configured yet. The VP_FILES R2 bucket is missing.");
  }
  return env.VP_FILES;
}

/**
 * Store one file. `ownerKey` is the random key the open form holds — it is how
 * an unattached upload is later claimed by the submission that owns it, in
 * place of the reference's uploader user id.
 */
export async function uploadDocument(env, { bytes, filename, kind, ownerKey, uploadedBy, requestId = null }, actor, settings) {
  const bucket = requireBucket(env);
  if (!DOCUMENT_KIND_LABELS[kind]) throw new UserError("Unknown document type.");
  if (!FORM_KEY_RE.test(String(ownerKey || ""))) throw new UserError("Invalid upload. Please reload the page and try again.");

  const maxBytes = (settings.maxUploadMb || 20) * 1024 * 1024;
  const verdict = inspect(bytes, { maxBytes });
  if (!verdict.ok) throw new UserError(verdict.reason, { file: verdict.reason });

  const sha256 = await sha256Hex(bytes);
  // The same bytes already here? Tell the caller, so the form can warn about a
  // re-submitted invoice. The file is still stored: the two uploads may
  // legitimately belong to different requests.
  const duplicate = await first(
    env,
    `SELECT d.id, d.original_name, d.created_at, r.reference, r.id AS request_id
       FROM vp_documents d
       LEFT JOIN vp_requests r ON r.id = d.request_id
      WHERE d.sha256 = ? AND d.request_id IS NOT NULL
      ORDER BY d.created_at LIMIT 1`,
    sha256
  );

  const id = uuid();
  const at = nowISO();
  const safeName = String(filename || "document")
    .replace(/[\\/]/g, "-").replace(/[^\w.\- ()]/g, "").slice(-120) || `document.${verdict.ext}`;
  const key = `vp/${at.slice(0, 4)}/${at.slice(5, 7)}/${id}.${verdict.ext}`;

  await bucket.put(key, bytes, {
    httpMetadata: { contentType: verdict.mime, contentDisposition: `inline; filename="${safeName}"` },
    customMetadata: { sha256, uploadedBy: String(uploadedBy).slice(0, 80), kind }
  });

  try {
    await runBatch(env, [
      env.DB.prepare(
        `INSERT INTO vp_documents
           (id, request_id, kind, r2_key, original_name, mime_type, size_bytes, sha256,
            scan_status, scan_detail, owner_key, uploaded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        id, requestId, kind, key, safeName, verdict.mime, bytes.length, sha256,
        verdict.quarantine ? "QUARANTINED" : "CLEAN", verdict.quarantine || null,
        ownerKey, String(uploadedBy).slice(0, 80), at
      ),
      auditStatement(env, {
        actor, action: "document.uploaded", entityType: "document", entityId: id,
        summary: `Uploaded ${DOCUMENT_KIND_LABELS[kind]} “${safeName}”${verdict.quarantine ? " (held for checking)" : ""}`,
        after: { name: safeName, sizeBytes: bytes.length, mimeType: verdict.mime, sha256 }
      })
    ]);
  } catch (err) {
    // Don't leave an orphan object behind if the row couldn't be written.
    await bucket.delete(key).catch(() => {});
    throw err;
  }

  return {
    document: documentView(await first(env, `SELECT * FROM vp_documents WHERE id = ?`, id)),
    quarantined: !!verdict.quarantine,
    quarantineReason: verdict.quarantine || null,
    duplicateOf: duplicate
      ? { id: duplicate.id, name: duplicate.original_name, reference: duplicate.reference, requestId: duplicate.request_id }
      : null
  };
}

export async function getDocument(env, id) {
  return first(env, `SELECT * FROM vp_documents WHERE id = ?`, id);
}

/** The stored object, for the download route. */
/**
 * The file's bytes as a stream, ready to hand to a Response. The R2 object
 * itself is deliberately not returned: passing one to `new Response()` yields
 * the string "[object Object]" rather than the file, with no error anywhere.
 */
export async function readDocumentBody(env, row) {
  const object = await requireBucket(env).get(row.r2_key);
  if (!object) throw new NotFoundError("That file is no longer stored.");
  return object.body;
}

export async function listRequestDocuments(env, requestId, { includeSuperseded = false } = {}) {
  const rows = await all(
    env,
    `SELECT * FROM vp_documents
      WHERE request_id = ? ${includeSuperseded ? "" : "AND is_current = 1"}
      ORDER BY CASE kind WHEN 'INVOICE' THEN 0 WHEN 'BOOKING_CONFIRMATION' THEN 1 ELSE 2 END, created_at`,
    requestId
  );
  return rows.map(documentView);
}

/**
 * Statements that attach freshly uploaded files to a request. The ownerKey
 * condition is the security boundary: a submission can only claim files
 * uploaded by the same form, and only while they are unattached.
 */
export function attachStatements(env, requestId, ownerKey, documentIds) {
  const ids = documentIds.filter(Boolean);
  if (!ids.length) return [];
  const { sql, binds } = inList(ids);
  return [
    env.DB.prepare(
      `UPDATE vp_documents SET request_id = ?
        WHERE id IN (${sql}) AND owner_key = ? AND request_id IS NULL`
    ).bind(requestId, ...binds, ownerKey)
  ];
}

/** Check the caller really owns these uploads before the submission goes ahead. */
export async function assertOwnedDocuments(env, ownerKey, documentIds, requestId = null) {
  const ids = [...new Set(documentIds.filter(Boolean))];
  if (!ids.length) return [];
  const { sql, binds } = inList(ids);
  const rows = await all(
    env,
    `SELECT id, kind, scan_status, request_id FROM vp_documents
      WHERE id IN (${sql}) AND owner_key = ? AND (request_id IS NULL OR request_id = ?)`,
    ...binds, ownerKey, requestId
  );
  if (rows.length !== ids.length) {
    throw new UserError("One of the uploaded files is no longer available. Please upload it again.", {
      invoiceDocumentId: "Please upload the invoice again"
    });
  }
  return rows;
}

/**
 * Replace a document. The old row is kept, marked superseded and pointing at
 * its replacement, so an invoice that was swapped can still be traced.
 */
export async function replaceDocument(env, oldId, newId, admin) {
  const [oldRow, newRow] = await Promise.all([getDocument(env, oldId), getDocument(env, newId)]);
  if (!oldRow || !newRow) throw new NotFoundError("That file no longer exists.");
  if (!oldRow.request_id) throw new UserError("That file isn't attached to a request yet.");

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_documents SET is_current = 0, superseded_by_id = ? WHERE id = ? AND is_current = 1`
      ).bind(newId, oldId),
      "That file has already been replaced."
    ),
    env.DB.prepare(
      `UPDATE vp_documents SET request_id = ?, kind = ?, version = ?, is_current = 1 WHERE id = ?`
    ).bind(oldRow.request_id, oldRow.kind, Number(oldRow.version) + 1, newId),
    auditStatement(env, {
      actor: admin, action: "document.replaced", entityType: "document", entityId: oldId,
      summary: `Replaced “${oldRow.original_name}” with “${newRow.original_name}”`,
      before: { id: oldId, name: oldRow.original_name }, after: { id: newId, name: newRow.original_name }
    })
  ]);
  return listRequestDocuments(env, oldRow.request_id);
}

/**
 * Remove an upload that hasn't been attached yet (the person changed their
 * mind before submitting). Attached documents are never deleted — the record
 * of what was approved against has to survive.
 */
export async function discardUnattached(env, id, ownerKey) {
  const row = await first(env, `SELECT * FROM vp_documents WHERE id = ? AND owner_key = ? AND request_id IS NULL`, id, ownerKey);
  if (!row) throw new NotFoundError("That file isn't there to remove.");
  await env.DB.prepare(`DELETE FROM vp_documents WHERE id = ? AND request_id IS NULL`).bind(id).run();
  await requireBucket(env).delete(row.r2_key).catch(() => {});
  return true;
}

/** Admin release of a quarantined file, once someone has looked at it. */
export async function clearQuarantine(env, id, admin, reason) {
  const row = await getDocument(env, id);
  if (!row) throw new NotFoundError("That file no longer exists.");
  await runBatch(env, [
    guarded(
      env.DB.prepare(`UPDATE vp_documents SET scan_status = 'CLEAN' WHERE id = ? AND scan_status = 'QUARANTINED'`).bind(id),
      "That file has already been released."
    ),
    auditStatement(env, {
      actor: admin, action: "document.quarantine_cleared", entityType: "document", entityId: id,
      summary: `Released held file “${row.original_name}”`, after: { reason }
    })
  ]);
  return documentView(await getDocument(env, id));
}
