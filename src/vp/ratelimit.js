/**
 * Rate limits. The reference keeps its buckets in process memory
 * (src/lib/rate-limit.ts); a Worker runs in many short-lived isolates spread
 * over Cloudflare's network, so a memory bucket would barely limit anything.
 * These live in D1 instead, incremented with one atomic UPSERT … RETURNING, so
 * simultaneous requests can't both slip under the limit.
 *
 * The limits themselves are the reference's.
 */
import { nowISO } from "../util.js";

export const LIMITS = {
  submit:     { limit: 60, windowSeconds: 3600, message: "Too many submissions from this connection. Please try again later." },
  draft:      { limit: 300, windowSeconds: 3600, message: "Too many changes from this connection. Please try again shortly." },
  venue_add:  { limit: 20, windowSeconds: 3600, message: "Too many new venues from this connection. Please try again later." },
  upload:     { limit: 40, windowSeconds: 3600, message: "Too many uploads from this connection. Please try again later." },
  lost_link:  { limit: 5,  windowSeconds: 3600, message: "Too many requests. Please try again later." },
  lost_link_email: { limit: 3, windowSeconds: 3600, message: "Too many requests. Please try again later." },
  admin_login: { limit: 8, windowSeconds: 900, message: "Too many sign-in attempts. Please wait 15 minutes and try again." },
  track:      { limit: 600, windowSeconds: 3600, message: "Too many requests. Please try again shortly." }
};

/** The caller's IP, as Cloudflare reports it. */
export function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
}

/**
 * Count one hit against `name` for `subject` (usually an IP).
 * Returns { allowed, remaining, retryAfterSeconds }.
 */
export async function consume(env, name, subject) {
  const rule = LIMITS[name];
  if (!rule) throw new Error(`Unknown rate limit ${name}`);
  const key = `${name}:${subject}`;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const resetIso = new Date(now + rule.windowSeconds * 1000).toISOString();

  const row = await env.DB.prepare(
    `INSERT INTO vp_rate_limits (key, count, reset_at) VALUES (?1, 1, ?3)
     ON CONFLICT (key) DO UPDATE SET
       count    = CASE WHEN vp_rate_limits.reset_at <= ?2 THEN 1   ELSE vp_rate_limits.count + 1 END,
       reset_at = CASE WHEN vp_rate_limits.reset_at <= ?2 THEN ?3  ELSE vp_rate_limits.reset_at END
     RETURNING count, reset_at`
  ).bind(key, nowIso, resetIso).first();

  const count = Number(row.count);
  const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(row.reset_at) - now) / 1000));
  return {
    allowed: count <= rule.limit,
    remaining: Math.max(0, rule.limit - count),
    retryAfterSeconds,
    message: rule.message
  };
}

/** Throwaway buckets pile up; the cron sweeps the expired ones. */
export async function pruneRateLimits(env) {
  const res = await env.DB.prepare(`DELETE FROM vp_rate_limits WHERE reset_at <= ?`).bind(nowISO()).run();
  return res.meta.changes || 0;
}
