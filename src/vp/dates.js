/**
 * Business dates for Venue Payments. Ported from the reference's
 * src/lib/dates.ts.
 *
 * Business dates (invoice date, due date, payment date…) are plain
 * "YYYY-MM-DD" strings, so they never drift with a timezone. "Today" and the
 * year used for references are taken in Europe/London (TIMEZONE in
 * src/config.js), so a BST change never shifts a date.
 */
import { TIMEZONE } from "../config.js";
import { londonDate } from "../util.js";

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const REPORTING_TIMEZONE = TIMEZONE;

export function isDateString(v) {
  if (typeof v !== "string") return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

/** The calendar date of `at` in Europe/London, as YYYY-MM-DD. */
export function dateInZone(at = new Date()) {
  return londonDate(at);
}

export const today = () => dateInZone();

export function addDays(date, days) {
  const m = DATE_RE.exec(date);
  if (!m) throw new Error(`Invalid date ${date}`);
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + days)).toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-05" -> "5 Mar 2026" */
export function formatDate(date) {
  if (!date) return "—";
  if (!isDateString(date)) return String(date);
  const [y, m, d] = date.split("-");
  return `${Number(d)} ${MONTHS_SHORT[Number(m) - 1]} ${y}`;
}

/** ISO timestamp -> "5 Mar 2026, 14:03" in Europe/London. */
export function formatDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: REPORTING_TIMEZONE,
    day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? "";
  return `${Number(get("day"))} ${get("month")} ${get("year")}, ${get("hour")}:${get("minute")}`;
}

/** The London calendar date of an ISO timestamp. */
export function dateOf(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : dateInZone(d);
}

export const DUE_STATUSES = ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED", "APPROVED", "PARTIALLY_PAID"];

/**
 * Overdue / Due soon are always calculated, never stored as a status —
 * so a date change or a payment updates them with no migration.
 */
export function dueIndicator(status, dueDate, dueSoonDays = 7, on = today()) {
  if (!dueDate || !DUE_STATUSES.includes(status)) return null;
  const diff = daysBetween(on, dueDate);
  if (diff < 0) return "OVERDUE";
  if (diff <= dueSoonDays) return "DUE_SOON";
  return null;
}
