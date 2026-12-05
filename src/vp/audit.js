/**
 * The append-only audit log.
 *
 * auditStatement returns a D1 statement rather than writing anything, so the
 * caller can put it in the SAME batch as the change it records — then the log
 * and the change are committed together, or neither is. The triggers in
 * src/vp/ddl.js block UPDATE and DELETE on vp_audit_log, so an entry can never
 * be edited away afterwards.
 *
 * `onlyIf` matters more than it looks. D1 has no way to abort a batch from
 * JavaScript part-way through: every statement in it runs. So when a change is
 * guarded (because someone else may have got there first), everything that
 * depends on it must carry the same condition, or a lost race would leave a
 * log entry for something that never happened.
 *
 * onlyIf: { requestId, opId } is that condition. opId is a fresh id the
 * decisive statement stamps into vp_requests.last_op_id, so it answers "was
 * the change mine?" — which a version number cannot, since two writers reading
 * version N both produce N+1.
 */
import { nowISO } from "../util.js";
import { toJson, uuid } from "./db.js";
import { clientIp } from "./ratelimit.js";

export function auditStatement(env, entry) {
  const actor = entry.actor || { kind: "system" };
  const guard = entry.onlyIf
    ? `EXISTS (SELECT 1 FROM vp_requests WHERE id = ? AND last_op_id = ?)`
    : `1`;
  const binds = [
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
  ];
  if (entry.onlyIf) binds.push(entry.onlyIf.requestId, entry.onlyIf.opId);

  return env.DB.prepare(
    `INSERT INTO vp_audit_log
       (id, actor_kind, actor_name, actor_email, action, entity_type, entity_id,
        request_reference, summary, before_json, after_json, ip, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ${guard}`
  ).bind(...binds);
}

/** For the few places with nothing to batch it with (e.g. a failed sign-in). */
export async function audit(env, entry) {
  await auditStatement(env, entry).run();
}

export const adminActor = (session, request) => ({ kind: "admin", name: session.name, request });
export const requestorActor = (email, request) => ({ kind: "requestor", email: email || null, request });
export const SYSTEM_ACTOR = { kind: "system" };
