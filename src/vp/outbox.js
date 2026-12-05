/**
 * The transactional email outbox. Ported from the reference's
 * src/lib/notifications/outbox.ts and worker.ts.
 *
 * An email is never sent from the request that caused it. Instead a row is
 * written to vp_outbox in the SAME env.DB.batch() as the change it announces,
 * so:
 *   - if the change didn't happen, the email isn't queued;
 *   - if the change happened, the email is queued, even if SES is down;
 *   - event_key is UNIQUE, so the same event can't be queued twice, however
 *     many times a request is retried.
 *
 * The queue is drained by the Worker's existing one-minute cron (scheduled()
 * in src/index.js), after the booking auto-cancel, which is untouched.
 */
import { nowISO } from "../util.js";
import { sendEmail, isMailerLive } from "../mailer.js";
import { all, uuid } from "./db.js";
import { render, TEMPLATES } from "./templates.js";

/** Minutes between attempts. Six attempts spans about 16 hours. */
export const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 720];
const STUCK_AFTER_MS = 10 * 60 * 1000;

/**
 * A statement that queues one email. Put it in the batch with the change.
 *
 * eventKey must describe the EVENT, not the moment — e.g.
 * `approved:<requestId>` or `payment:<paymentId>` — so a retry of the same
 * logical change doesn't send a second email.
 */
export function queueStatement(env, { template, payload, to, toName, requestId, eventKey, onlyIf }) {
  if (!TEMPLATES[template]) throw new Error(`Unknown email template: ${template}`);
  const at = nowISO();
  const subject = TEMPLATES[template].subject(payload);
  // Conditional for the same reason the audit entry is: a batch's statements
  // all run, so an email mustn't be queued for a change that lost its race.
  const guard = onlyIf ? `EXISTS (SELECT 1 FROM vp_requests WHERE id = ? AND last_op_id = ?)` : `1`;
  const binds = [
    uuid(), eventKey, template, requestId ?? null,
    to, toName ?? null, subject, JSON.stringify(payload), at, at, at
  ];
  if (onlyIf) binds.push(onlyIf.requestId, onlyIf.opId);
  return env.DB.prepare(
    `INSERT INTO vp_outbox
       (id, event_key, template, request_id, to_email, to_name, subject, payload,
        status, next_attempt_at, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?
      WHERE ${guard}
     ON CONFLICT (event_key) DO NOTHING`
  ).bind(...binds);
}

/**
 * Send up to `limit` due emails. Claiming is a single atomic UPDATE …
 * RETURNING, so two overlapping cron runs can never send the same email twice.
 */
export async function drainOutbox(env, { limit = 20 } = {}) {
  const now = nowISO();

  // Anything left SENDING by a Worker that died mid-send goes back in the queue.
  await env.DB.prepare(
    `UPDATE vp_outbox SET status = 'PENDING', locked_at = NULL, updated_at = ?
      WHERE status = 'SENDING' AND locked_at IS NOT NULL AND locked_at <= ?`
  ).bind(now, new Date(Date.now() - STUCK_AFTER_MS).toISOString()).run();

  const claimed = await env.DB.prepare(
    `UPDATE vp_outbox
        SET status = 'SENDING', locked_at = ?1, attempts = attempts + 1, updated_at = ?1
      WHERE id IN (
        SELECT id FROM vp_outbox
         WHERE status = 'PENDING' AND next_attempt_at <= ?1
         ORDER BY next_attempt_at
         LIMIT ?2
      )
      RETURNING id, template, payload, to_email, to_name, attempts, max_attempts`
  ).bind(now, limit).all();

  const rows = claimed.results || [];
  let sent = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload);
      const { subject, html, text } = render(row.template, payload);
      // sendEmail returns false when the AWS keys are absent: it logs the email
      // instead, exactly as the requisitions notification does. That counts as
      // sent — there is nothing to retry, and a dev database shouldn't fill up
      // with permanently failing rows.
      await sendEmail(env, {
        to: row.to_email,
        subject,
        html,
        text,
        replyTo: env.VENUE_PAYMENTS_FINANCE_EMAIL || undefined
      });
      await env.DB.prepare(
        `UPDATE vp_outbox SET status = 'SENT', sent_at = ?, locked_at = NULL, last_error = NULL, updated_at = ?
          WHERE id = ?`
      ).bind(nowISO(), nowISO(), row.id).run();
      sent++;
    } catch (err) {
      failed++;
      const attempts = Number(row.attempts);
      const max = Number(row.max_attempts);
      const message = String((err && err.message) || err).slice(0, 500);
      if (attempts >= max) {
        await env.DB.prepare(
          `UPDATE vp_outbox SET status = 'FAILED', locked_at = NULL, last_error = ?, updated_at = ? WHERE id = ?`
        ).bind(message, nowISO(), row.id).run();
        console.error(`vp outbox: giving up on ${row.template} after ${attempts} attempts:`, message);
      } else {
        const minutes = BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length - 1)];
        await env.DB.prepare(
          `UPDATE vp_outbox SET status = 'PENDING', locked_at = NULL, last_error = ?,
                                next_attempt_at = ?, updated_at = ? WHERE id = ?`
        ).bind(message, new Date(Date.now() + minutes * 60000).toISOString(), nowISO(), row.id).run();
        console.warn(`vp outbox: ${row.template} failed (attempt ${attempts}), retrying in ${minutes}m:`, message);
      }
    }
  }

  return { claimed: rows.length, sent, failed, live: isMailerLive(env) };
}

/** For the admin "email log" screen. */
export async function listOutbox(env, { status, requestId, limit = 100 } = {}) {
  const where = [];
  const binds = [];
  if (status) {
    where.push("status = ?");
    binds.push(status);
  }
  if (requestId) {
    where.push("request_id = ?");
    binds.push(requestId);
  }
  const rows = await all(
    env,
    `SELECT o.id, o.template, o.to_email, o.to_name, o.subject, o.status, o.attempts,
            o.next_attempt_at, o.sent_at, o.last_error, o.created_at, r.reference
       FROM vp_outbox o
       LEFT JOIN vp_requests r ON r.id = o.request_id
       ${where.length ? "WHERE " + where.map((w) => "o." + w).join(" AND ") : ""}
       ORDER BY o.created_at DESC
       LIMIT ?`,
    ...binds, limit
  );
  // Named the way every other view in this feature is, so the admin page
  // doesn't have to know the column names.
  return rows.map((r) => ({
    id: r.id,
    template: r.template,
    toEmail: r.to_email,
    toName: r.to_name || "",
    subject: r.subject || "",
    status: r.status,
    attempts: Number(r.attempts),
    nextAttemptAt: r.next_attempt_at,
    sentAt: r.sent_at,
    lastError: r.last_error || "",
    createdAt: r.created_at,
    reference: r.reference || ""
  }));
}

/** Put a failed email back in the queue (admin button). */
export async function retryOutbox(env, id) {
  const res = await env.DB.prepare(
    `UPDATE vp_outbox SET status = 'PENDING', attempts = 0, next_attempt_at = ?, last_error = NULL, updated_at = ?
      WHERE id = ? AND status = 'FAILED'`
  ).bind(nowISO(), nowISO(), id).run();
  return (res.meta.changes || 0) > 0;
}
