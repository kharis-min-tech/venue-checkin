/**
 * Periods for the finance dashboard. Ported from the reference's
 * src/lib/reports/period.ts.
 *
 * Everything is a pair of 'YYYY-MM-DD' business dates, worked out in
 * Europe/London, so a report run at 00:30 in summer covers the day the person
 * thinks it does.
 *
 * The financial year start month is a setting, so a church that runs April to
 * March gets the same figures as one that runs January to December without
 * anybody editing code.
 */
import { addDays, dateInZone, today } from "../dates.js";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];
const MONTHS_SHORT = MONTHS.map((m) => m.slice(0, 3));

/** '2026-03-17' -> '2026-03' */
export const monthKey = (date) => String(date).slice(0, 7);

/** '2026-03' -> 'Mar 2026' */
export function monthLabel(key) {
  const [y, m] = String(key).split("-");
  return `${MONTHS_SHORT[Number(m) - 1]} ${y}`;
}

/** '2026-03' -> 'March 2026' */
export function monthLabelLong(key) {
  const [y, m] = String(key).split("-");
  return `${MONTHS[Number(m) - 1]} ${y}`;
}

/** The first and last day of a month, inclusive. */
export function monthRange(key) {
  const [y, m] = String(key).split("-").map(Number);
  const from = `${key}-01`;
  const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { from, to };
}

/** Shift a month key by whole months: ('2026-01', -2) -> '2025-11'. */
export function shiftMonth(key, months) {
  const [y, m] = String(key).split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  return `${String(Math.floor(total / 12)).padStart(4, "0")}-${String((total % 12) + 1).padStart(2, "0")}`;
}

/** `count` month keys ending at `endKey`, oldest first. */
export function monthsEnding(endKey, count) {
  return Array.from({ length: count }, (_, i) => shiftMonth(endKey, i - (count - 1)));
}

/** The day exactly one year before, clamped so 29 Feb lands on 28 Feb. */
export function sameDayLastYear(date) {
  const [y, m, d] = String(date).split("-").map(Number);
  const lastDay = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
  return `${y - 1}-${String(m).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
}

export const shiftYear = (date, years) => {
  const [y, m, d] = String(date).split("-").map(Number);
  const lastDay = new Date(Date.UTC(y + years, m, 0)).getUTCDate();
  return `${y + years}-${String(m).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
};

/**
 * The financial year containing `on`.
 * startMonth is 1–12; 4 means "April to March".
 */
export function financialYear(on, startMonth = 1) {
  const [y, m] = String(on).split("-").map(Number);
  const startYear = m >= startMonth ? y : y - 1;
  const from = `${startYear}-${String(startMonth).padStart(2, "0")}-01`;
  const endMonthKey = shiftMonth(monthKey(from), 11);
  const to = monthRange(endMonthKey).to;
  return {
    from,
    to,
    startKey: monthKey(from),
    endKey: endMonthKey,
    label: startMonth === 1 ? String(startYear) : `${startYear}/${String(startYear + 1).slice(2)}`,
    months: monthsEnding(endMonthKey, 12)
  };
}

/** The financial year to date: its first day up to `on`. */
export function yearToDate(on, startMonth = 1) {
  const fy = financialYear(on, startMonth);
  return { from: fy.from, to: on, label: `${fy.label} to date`, financialYear: fy };
}

/**
 * Resolve the dashboard's URL query into a period.
 *
 * Accepted: ?period=month|quarter|fy|ytd|12m|custom with ?from=&to=
 * Anything missing or unparseable falls back to the financial year to date,
 * which is the figure finance is asked for most often.
 */
export function resolvePeriod(query = {}, { startMonth = 1, on = today() } = {}) {
  const period = String(query.period || "ytd");
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));

  if (period === "custom" && isDate(query.from) && isDate(query.to) && query.from <= query.to) {
    return { key: "custom", from: query.from, to: query.to, label: `${query.from} to ${query.to}` };
  }
  if (period === "month") {
    const key = /^\d{4}-\d{2}$/.test(String(query.month || "")) ? query.month : monthKey(on);
    const { from, to } = monthRange(key);
    return { key: "month", month: key, from, to, label: monthLabelLong(key) };
  }
  if (period === "quarter") {
    const endKey = monthKey(on);
    const months = monthsEnding(endKey, 3);
    return {
      key: "quarter",
      from: monthRange(months[0]).from,
      to: monthRange(endKey).to,
      label: `${monthLabel(months[0])} – ${monthLabel(endKey)}`
    };
  }
  if (period === "12m") {
    const endKey = monthKey(on);
    const months = monthsEnding(endKey, 12);
    return {
      key: "12m",
      from: monthRange(months[0]).from,
      to: monthRange(endKey).to,
      label: `${monthLabel(months[0])} – ${monthLabel(endKey)}`,
      months
    };
  }
  if (period === "fy") {
    const fy = financialYear(isDate(query.on) ? query.on : on, startMonth);
    return { key: "fy", from: fy.from, to: fy.to, label: `Financial year ${fy.label}`, financialYear: fy };
  }
  const ytd = yearToDate(on, startMonth);
  return { key: "ytd", from: ytd.from, to: ytd.to, label: ytd.label, financialYear: ytd.financialYear };
}

/**
 * The same stretch of time a year earlier, for the "compared with last year"
 * figures. Same length, same point in the year — not the previous period,
 * which would compare March with February.
 */
export function previousYearPeriod(period) {
  return {
    from: shiftYear(period.from, -1),
    to: shiftYear(period.to, -1),
    label: `${shiftYear(period.from, -1)} to ${shiftYear(period.to, -1)}`
  };
}

/** Age buckets for the outstanding-commitments chart, relative to the due date. */
export const AGE_BUCKETS = [
  { key: "overdue_60", label: "Over 60 days overdue", maxDays: -60 },
  { key: "overdue_30", label: "31–60 days overdue", maxDays: -30 },
  { key: "overdue_0", label: "1–30 days overdue", maxDays: -1 },
  { key: "due_7", label: "Due within 7 days", maxDays: 7 },
  { key: "due_30", label: "Due in 8–30 days", maxDays: 30 },
  { key: "due_later", label: "Due later", maxDays: Infinity },
  { key: "no_date", label: "No due date", maxDays: null }
];

/** Which bucket a due date falls in, `daysUntilDue` being negative when overdue. */
export function ageBucket(dueDate, on = today()) {
  if (!dueDate) return "no_date";
  const days = Math.round((Date.parse(`${dueDate}T00:00:00Z`) - Date.parse(`${on}T00:00:00Z`)) / 86400000);
  for (const bucket of AGE_BUCKETS) {
    if (bucket.maxDays === null) continue;
    if (days <= bucket.maxDays) return bucket.key;
  }
  return "due_later";
}

export { addDays, dateInZone, today };
