/**
 * The reporting engine. Ported from the reference's src/lib/reports/engine.ts.
 *
 * Every figure on the dashboard comes from vp_ledger — the append-only record
 * of each change to money, with the date it took effect. Nothing is estimated
 * and nothing is cached, so a balance can always be traced to the lines that
 * make it up, and a correction dated last March changes last March's figures
 * rather than this month's.
 *
 * The identity the whole dashboard rests on:
 *
 *   outstanding(as at D) = Σ APPROVED
 *                        + Σ COMMITMENT_CANCELLED   (negative)
 *                        − Σ cash                   (PAYMENT + REVERSAL + ADJUSTMENT)
 *
 * which makes each month's closing balance exactly the next month's opening
 * balance, by construction rather than by a reconciliation step. The test
 * suite checks that on two years of generated history.
 *
 * `awaiting` is the same idea one stage earlier: money asked for but not yet
 * decided, Σ REQUESTED + Σ REQUEST_WITHDRAWN.
 */
import { all } from "../db.js";
import { venueRootMap } from "../venues.js";
import { monthKey, monthRange, monthsEnding, shiftMonth } from "./period.js";

/** Ledger types, grouped by what they mean to a balance. */
export const CASH_TYPES = ["PAYMENT", "REVERSAL", "ADJUSTMENT"];
export const COMMITMENT_TYPES = ["APPROVED", "COMMITMENT_CANCELLED"];
export const PIPELINE_TYPES = ["REQUESTED", "REQUEST_WITHDRAWN"];

/** The dates a report can be grouped by. */
export const DATE_FIELDS = {
  effective: { column: "l.effective_date", label: "When it took effect" },
  invoice: { column: "r.invoice_date", label: "Invoice date" },
  due: { column: "r.due_date", label: "Payment due date" },
  booking: { column: "r.booking_start_date", label: "Booking date" },
  submitted: { column: "substr(r.submitted_at, 1, 10)", label: "Submission date" }
};

/**
 * Ledger lines with everything a report needs to group them, newest last.
 *
 * `venueRootId` follows merge chains, so spend at a venue that was later
 * merged still rolls up to the surviving venue — the ledger itself keeps the
 * venue id it was written with, because it is immutable.
 */
export async function loadLedger(env, { from, to, branchId = "", venueId = "", dateField = "effective" } = {}) {
  const field = DATE_FIELDS[dateField] ? dateField : "effective";
  const column = DATE_FIELDS[field].column;

  const where = [];
  const binds = [];
  if (from) {
    where.push(`${column} >= ?`);
    binds.push(from);
  }
  if (to) {
    where.push(`${column} <= ?`);
    binds.push(to);
  }
  if (branchId) {
    where.push(`l.branch_id = ?`);
    binds.push(branchId);
  }
  if (venueId) {
    // Match the venue or anything merged into it, so a drill-down from a
    // merged venue's row shows the same lines the total was built from.
    where.push(`(l.venue_id = ? OR l.venue_id IN (SELECT id FROM vp_venues WHERE merged_into_id = ?))`);
    binds.push(venueId, venueId);
  }
  // A line with no date in the chosen field can't be placed in a period.
  where.push(`${column} IS NOT NULL`);

  const [rows, roots] = await Promise.all([
    all(
      env,
      `SELECT l.id, l.type, l.amount_pence, l.effective_date, l.occurred_at, l.actor_name, l.note,
              l.request_id, l.payment_id, l.branch_id, l.venue_id, l.invoice_id,
              ${column} AS group_date,
              r.reference, r.status, r.due_date, r.invoice_date, r.invoice_number,
              r.booking_start_date, r.submitted_at, r.first_name, r.last_name, r.email,
              r.requested_pence, r.approved_pence, r.paid_pence,
              b.name AS branch_name, v.name AS venue_name
         FROM vp_ledger l
         JOIN vp_requests r    ON r.id = l.request_id
         LEFT JOIN vp_branches b ON b.id = l.branch_id
         LEFT JOIN vp_venues v   ON v.id = l.venue_id
        WHERE ${where.join(" AND ")}
        ORDER BY ${column}, l.occurred_at`,
      ...binds
    ),
    venueRootMap(env)
  ]);

  return rows.map((row) => ({
    ...row,
    amountPence: Number(row.amount_pence),
    groupDate: row.group_date,
    venueRootId: roots.get(row.venue_id) || row.venue_id,
    venueRootName: row.venue_name
  }));
}

const zeroTotals = () => ({
  requested: 0, withdrawn: 0, approved: 0, cancelled: 0,
  payment: 0, reversal: 0, adjustment: 0
});

function addRow(totals, row) {
  switch (row.type) {
    case "REQUESTED": totals.requested += row.amountPence; break;
    case "REQUEST_WITHDRAWN": totals.withdrawn += row.amountPence; break;
    case "APPROVED": totals.approved += row.amountPence; break;
    case "COMMITMENT_CANCELLED": totals.cancelled += row.amountPence; break;
    case "PAYMENT": totals.payment += row.amountPence; break;
    case "REVERSAL": totals.reversal += row.amountPence; break;
    case "ADJUSTMENT": totals.adjustment += row.amountPence; break;
    default: break;
  }
  return totals;
}

/** The derived figures every part of the dashboard uses. */
export function derive(totals) {
  const netPaid = totals.payment + totals.reversal + totals.adjustment;
  return {
    ...totals,
    netPaid,
    // Movement in the amount still owed, over this stretch of time.
    committedChange: totals.approved + totals.cancelled - netPaid,
    awaitingChange: totals.requested + totals.withdrawn
  };
}

export function summarise(rows) {
  return derive(rows.reduce(addRow, zeroTotals()));
}

/** Totals per group, as a Map keyed by whatever `keyOf` returns. */
export function groupBy(rows, keyOf) {
  const map = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null || key === undefined) continue;
    if (!map.has(key)) map.set(key, zeroTotals());
    addRow(map.get(key), row);
  }
  return new Map([...map].map(([key, totals]) => [key, derive(totals)]));
}

/**
 * The amount still owed and the amount still awaiting a decision, as they
 * stood at the end of `date`. Computed from every line up to that day, which
 * is the only way a balance can be right after a backdated correction.
 */
export async function balancesAsAt(env, date, { branchId = "", venueId = "" } = {}) {
  const rows = await loadLedger(env, { to: date, branchId, venueId, dateField: "effective" });
  const t = summarise(rows);
  return {
    outstandingPence: t.approved + t.cancelled - t.netPaid,
    awaitingPence: t.requested + t.withdrawn,
    approvedToDatePence: t.approved,
    paidToDatePence: t.netPaid
  };
}

/**
 * The 12-month breakdown.
 *
 * Opening balance is rebuilt from every line before the window, then each
 * month's closing balance is its opening plus that month's movement — so the
 * closing figure of one month IS the opening figure of the next, with nothing
 * to reconcile.
 */
export async function monthlyBreakdown(env, { endKey = monthKey(new Date().toISOString()), months = 12, branchId = "", venueId = "" } = {}) {
  const keys = monthsEnding(endKey, months);
  const windowFrom = monthRange(keys[0]).from;
  const windowTo = monthRange(endKey).to;

  const [opening, rows] = await Promise.all([
    balancesAsAt(env, lastDayBefore(windowFrom), { branchId, venueId }),
    loadLedger(env, { from: windowFrom, to: windowTo, branchId, venueId, dateField: "effective" })
  ]);

  const byMonth = groupBy(rows, (row) => monthKey(row.effective_date));
  let outstanding = opening.outstandingPence;
  let awaiting = opening.awaitingPence;

  const monthsOut = keys.map((key) => {
    const t = byMonth.get(key) || derive(zeroTotals());
    const openingPence = outstanding;
    const openingAwaitingPence = awaiting;
    outstanding += t.committedChange;
    awaiting += t.awaitingChange;
    return {
      key,
      ...t,
      openingPence,
      closingPence: outstanding,
      openingAwaitingPence,
      closingAwaitingPence: awaiting,
      range: monthRange(key)
    };
  });

  // Summed from the months rather than from the rows, so the table's footer
  // always equals the column of figures sitting above it.
  const summed = monthsOut.reduce(
    (acc, m) => {
      for (const k of Object.keys(acc)) acc[k] += m[k];
      return acc;
    },
    zeroTotals()
  );

  return {
    months: monthsOut,
    openingPence: opening.outstandingPence,
    closingPence: outstanding,
    totals: derive(summed),
    windowFrom,
    windowTo,
    // True when every month's opening equals the previous month's closing.
    // It holds by construction; the tests assert it on generated history so a
    // future change to the ledger types can't quietly break it.
    balancesChain: monthsOut.every((m, i) => i === 0 || m.openingPence === monthsOut[i - 1].closingPence)
  };
}

/** The day before a 'YYYY-MM-DD' date. */
export function lastDayBefore(date) {
  const [y, m, d] = String(date).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/** Spend per branch over a window, biggest first. */
export function byBranch(rows) {
  const map = groupBy(rows, (row) => row.branch_id || "");
  const names = new Map(rows.map((row) => [row.branch_id || "", row.branch_name || "No branch recorded"]));
  return [...map]
    .map(([id, totals]) => ({ id, name: names.get(id), ...totals }))
    .sort((a, b) => b.netPaid - a.netPaid || b.approved - a.approved);
}

/** Spend per venue over a window, following merges, biggest first. */
export function byVenue(rows, limit = 10) {
  const map = groupBy(rows, (row) => row.venueRootId || "");
  const names = new Map();
  for (const row of rows) names.set(row.venueRootId || "", row.venueRootName || "No venue recorded");
  const list = [...map]
    .map(([id, totals]) => ({ id, name: names.get(id), ...totals }))
    .sort((a, b) => b.netPaid - a.netPaid || b.approved - a.approved);
  const top = list.slice(0, limit);
  const rest = list.slice(limit);
  if (rest.length) {
    const other = rest.reduce(
      (acc, v) => {
        for (const k of Object.keys(zeroTotals())) acc[k] += v[k];
        return acc;
      },
      zeroTotals()
    );
    top.push({ id: "", name: `${rest.length} other venue${rest.length === 1 ? "" : "s"}`, isOther: true, ...derive(other) });
  }
  return top;
}

/** Monthly series for the trends chart. */
export function monthlySeries(rows, keys) {
  const byMonth = groupBy(rows, (row) => monthKey(row.groupDate));
  return keys.map((key) => {
    const t = byMonth.get(key) || derive(zeroTotals());
    return {
      key,
      requestedPence: t.requested,
      approvedPence: t.approved,
      paidPence: t.netPaid
    };
  });
}

export { monthKey, monthRange, monthsEnding, shiftMonth, zeroTotals };
