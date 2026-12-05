/**
 * What Venue Payments does on the cron tick.
 *
 * The Worker's scheduled() handler already runs every minute to auto-cancel
 * no-show bookings. This is added alongside it as a separate, independently
 * failing task: if the outbox throws, expireNoShows still ran, and the other
 * way round. Nothing here touches booking data.
 *
 * Three jobs:
 *   every minute  — send whatever is waiting in the email outbox
 *   every hour    — sweep expired rate-limit buckets
 *   once a day    — email finance the due-soon and overdue list
 */
import { nowISO } from "../util.js";
import { all, first } from "./db.js";
import { dateInZone } from "./dates.js";
import { getSettings } from "./settings.js";
import { drainOutbox, queueStatement } from "./outbox.js";
import { pruneRateLimits } from "./ratelimit.js";
import { baseUrl } from "./links.js";
import { formatMoney } from "./money.js";

/**
 * The daily reminder, queued at most once per London day.
 *
 * The UNIQUE event_key on vp_outbox is what makes "at most once" true rather
 * than hopeful: the cron runs 1,440 times a day, and every run after the
 * first conflicts on the key and does nothing.
 */
export async function queueDailyReminder(env, settings, { on = dateInZone(), base = "" } = {}) {
  const dueSoonDays = settings.dueSoonDays || 7;
  const horizon = new Date(Date.parse(`${on}T00:00:00Z`) + dueSoonDays * 86400000)
    .toISOString().slice(0, 10);

  const rows = await all(
    env,
    `SELECT r.reference, r.status, r.due_date, r.requested_pence, r.approved_pence, r.paid_pence,
            r.first_name, r.last_name, v.name AS venue_name, b.name AS branch_name, r.access_token
       FROM vp_requests r
       LEFT JOIN vp_venues v   ON v.id = r.venue_id
       LEFT JOIN vp_branches b ON b.id = r.branch_id
      WHERE r.status IN ('SUBMITTED','UNDER_REVIEW','INFORMATION_REQUIRED','APPROVED','PARTIALLY_PAID')
        AND r.due_date IS NOT NULL
        AND r.due_date <= ?
      ORDER BY r.due_date`,
    horizon
  );

  const awaiting = await first(
    env,
    `SELECT COUNT(*) AS n FROM vp_requests WHERE status IN ('SUBMITTED','UNDER_REVIEW')`
  );

  // Nothing needs attention: no email. A daily "all clear" trains people to
  // ignore the one that matters.
  if (!rows.length && Number(awaiting.n) === 0) return { queued: false, reason: "nothing due" };

  const line = (r) => ({
    reference: r.reference,
    venueName: r.venue_name || "",
    branchName: r.branch_name || "",
    requestorName: `${r.first_name || ""} ${r.last_name || ""}`.trim(),
    dueDate: r.due_date,
    status: r.status,
    amount: formatMoney(
      r.approved_pence === null
        ? Number(r.requested_pence || 0)
        : Number(r.approved_pence) - Number(r.paid_pence || 0)
    )
  });

  const overdue = rows.filter((r) => r.due_date < on).map(line);
  const dueSoon = rows.filter((r) => r.due_date >= on).map(line);

  await env.DB.batch([
    queueStatement(env, {
      template: "finance_daily_reminder",
      to: settings.financeTeamEmail,
      toName: "Finance team",
      requestId: null,
      eventKey: `daily:${on}`,
      payload: {
        date: on,
        overdue,
        dueSoon,
        dueSoonDays,
        awaitingReview: Number(awaiting.n),
        adminUrl: base ? `${base}/venue-payments/admin/` : ""
      }
    })
  ]);
  return { queued: true, overdue: overdue.length, dueSoon: dueSoon.length };
}

/**
 * Run the Venue Payments side of the cron tick.
 *
 * Every step is caught separately: one failing job must not stop the others,
 * and the email outbox in particular should keep draining even if the daily
 * reminder query has a problem.
 */
export async function vpCron(env, { request = null, now = new Date() } = {}) {
  const result = { sent: 0, failed: 0, pruned: 0, reminder: null, errors: [] };
  if (!env.DB) return result;

  const settings = await getSettings(env).catch((err) => {
    result.errors.push(`settings: ${err.message}`);
    return null;
  });
  if (!settings) return result;

  try {
    const drained = await drainOutbox(env, { limit: 20 });
    result.sent = drained.sent;
    result.failed = drained.failed;
  } catch (err) {
    result.errors.push(`outbox: ${err.message}`);
  }

  // Hourly, on the first tick of the hour.
  if (now.getUTCMinutes() === 0) {
    try {
      result.pruned = await pruneRateLimits(env);
    } catch (err) {
      result.errors.push(`rate limits: ${err.message}`);
    }
  }

  // The reminder hour is a setting, read in London time so 08:00 means 08:00
  // all year. The event key makes a double send impossible, so the hour check
  // is only here to avoid 1,439 pointless queries a day.
  try {
    const londonHour = Number(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/London", hour: "2-digit", hour12: false
      }).format(now)
    );
    if (londonHour === (settings.reminderHour ?? 8)) {
      result.reminder = await queueDailyReminder(env, settings, {
        on: dateInZone(now),
        base: request ? baseUrl(env, request) : (env.VENUE_PAYMENTS_BASE_URL || "")
      });
    }
  } catch (err) {
    result.errors.push(`reminder: ${err.message}`);
  }

  if (result.errors.length) console.error("Venue Payments cron:", result.errors.join("; "), "at", nowISO());
  return result;
}
