/**
 * The append-only audit log.
 *
 * auditStatement returns a D1 statement rather than writing anything, so the
 * caller can put it in the SAME batch as the change it records — then the log
 * and the change are committed together, or neither is. The triggers in
 * src/vp/ddl.js block UPDATE and DELETE on vp_audit_log, so an entry can never
 * be edited away afterwards.
 */
import { nowISO } from "../util.js";
import { toJson, uuid } from "./db.js";
import { clientIp } from "./ratelimit.js";

/**
 * entry: {
 *   actor:  { kind: "admin"|"requestor"|"system", name?, email? }
 *   action: "request.approved" | "payment.recorded" | …
 *   entityType, entityId, reference?, summary, before?, after?, request?
 * }
 */
export function auditStatement(env, entry) {
  const actor = entry.actor || { kind: "system" };
  return env.DB.prepare(
    `INSERT INTO vp_audit_log
       (id, actor_kind, actor_name, actor_email, action, entity_type, entity_id,
        request_reference, summary, before_json, after_json, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    uuid(),
    actor.kind,
    actor.name ?? null,
    actor.email ?? null,
    entry.action,
    entry.entityType,
    entry.entityId ?? null,
    entry.reference ?? null,
    entry.summary,
    toJson(entry.before),
    toJson(entry.after),
    entry.request ? clientIp(entry.request) : (entry.ip ?? null),
    nowISO()
  );
}

/** For the few places with nothing to batch it with (e.g. a failed sign-in). */
export async function audit(env, entry) {
  await auditStatement(env, entry).run();
}

export const adminActor = (session, request) => ({ kind: "admin", name: session.name, request });
export const requestorActor = (email) => ({ kind: "requestor", email: email || null });
export const systemActor = { kind: "system" };
