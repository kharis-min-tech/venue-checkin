/**
 * Drill-down: the lines behind any figure on the dashboard. Ported from the
 * reference's src/lib/reports/drill.ts.
 *
 * Every card, every chart column and every cell of the 12-month breakdown
 * carries the parameters needed to come back here and list exactly what it was
 * built from. That is the point of keeping the ledger: a total nobody can
 * check is a total nobody trusts, and "where did that £4,000 come from?" is
 * the first question anyone asks of a finance report.
 *
 * Two kinds of metric:
 *   ledger metrics  — sums of ledger lines in a window (requested, approved,
 *                     paid, adjustments, cancelled, netpaid)
 *   state metrics   — requests in a particular state (outstanding, overdue,
 *                     awaiting, scheduled, completed, rejected, received)
 * Both return rows the same shape, so one table renders either.
 */
import { all } from "../db.js";
import { dueIndicator, today } from "../dates.js";
import { REQUEST_STATUS_LABELS } from "../labels.js";
import { DATE_FIELDS, loadLedger } from "./engine.js";

/** The ledger types each ledger metric adds up. */
const LEDGER_METRICS = {
  requested: { types: ["REQUESTED"], label: "Requested" },
  approved: { types: ["APPROVED"], label: "Approved" },
  paid: { types: ["PAYMENT"], label: "Payments" },
  adjustments: { types: ["REVERSAL", "ADJUSTMENT"], label: "Reversals and adjustments" },
  cancelled: { types: ["COMMITMENT_CANCELLED", "REQUEST_WITHDRAWN"], label: "Cancelled and withdrawn" },
  netpaid: { types: ["PAYMENT", "REVERSAL", "ADJUSTMENT"], label: "Paid, net of corrections" }
};

const STATE_METRICS = {
  outstanding: {
    label: "Approved but not yet paid",
    statuses: ["APPROVED", "PARTIALLY_PAID"],
    amount: "outstanding"
  },
  overdue: {
    label: "Past the due date",
    statuses: ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED", "APPROVED", "PARTIALLY_PAID"],
    amount: "outstanding",
    extra: () => ({ sql: "r.due_date IS NOT NULL AND r.due_date < ?", binds: [today()] })
  },
  scheduled: {
    label: "Approved and not yet due",
    statuses: ["APPROVED", "PARTIALLY_PAID"],
    amount: "outstanding",
    extra: () => ({ sql: "(r.due_date IS NULL OR r.due_date >= ?)", binds: [today()] })
  },
  awaiting: {
    label: "Awaiting a decision",
    statuses: ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED"],
    amount: "requested"
  },
  received: { label: "Submitted", statuses: null, amount: "requested", dateColumn: "substr(r.submitted_at, 1, 10)" },
  completed: { label: "Paid in full", statuses: ["PAID"], amount: "paid", dateColumn: "substr(r.paid_at, 1, 10)" },
  rejected: { label: "Rejected", statuses: ["REJECTED"], amount: "requested", dateColumn: "substr(r.rejected_at, 1, 10)" }
};

export const DRILL_METRICS = [...Object.keys(LEDGER_METRICS), ...Object.keys(STATE_METRICS)];

export function metricLabel(metric) {
  return (LEDGER_METRICS[metric] || STATE_METRICS[metric] || {}).label || metric;
}

/**
 * options: { metric, from, to, branchId, venueId, dateField, limit }
 * Returns { metric, label, from, to, totalPence, rows, truncated }.
 */
export async function drill(env, options) {
  const metric = String(options.metric || "");
  if (LEDGER_METRICS[metric]) return drillLedger(env, metric, options);
  if (STATE_METRICS[metric]) return drillState(env, metric, options);
  return { metric, label: metric, from: options.from, to: options.to, totalPence: 0, rows: [], unknown: true };
}

async function drillLedger(env, metric, { from, to, branchId = "", venueId = "", dateField = "effective", limit = 500 }) {
  const rows = await loadLedger(env, { from, to, branchId, venueId, dateField });
  const wanted = LEDGER_METRICS[metric].types;
  const lines = rows
    .filter((row) => wanted.includes(row.type))
    .map((row) => ({
      kind: "ledger",
      type: row.type,
      requestId: row.request_id,
      reference: row.reference,
      status: row.status,
      statusLabel: REQUEST_STATUS_LABELS[row.status] || row.status,
      amountPence: row.amountPence,
      date: row.groupDate,
      effectiveDate: row.effective_date,
      venueName: row.venue_name || "",
      branchName: row.branch_name || "",
      invoiceNumber: row.invoice_number || "",
      requestorName: `${row.first_name || ""} ${row.last_name || ""}`.trim(),
      actorName: row.actor_name || "",
      note: row.note || ""
    }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  return {
    metric,
    label: metricLabel(metric),
    from, to,
    dateFieldLabel: DATE_FIELDS[dateField] ? DATE_FIELDS[dateField].label : "",
    totalPence: lines.reduce((t, l) => t + l.amountPence, 0),
    count: lines.length,
    rows: lines.slice(0, limit),
    truncated: lines.length > limit
  };
}

async function drillState(env, metric, { from, to, branchId = "", venueId = "", limit = 500 }) {
  const spec = STATE_METRICS[metric];
  const where = ["r.status <> 'DRAFT'"];
  const binds = [];

  if (spec.statuses) {
    where.push(`r.status IN (${spec.statuses.map(() => "?").join(",")})`);
    binds.push(...spec.statuses);
  }
  if (spec.extra) {
    const extra = spec.extra();
    where.push(extra.sql);
    binds.push(...extra.binds);
  }
  // Only the metrics that describe something that HAPPENED in a period get
  // date-filtered. "Outstanding" is a position as it stands now, not an event,
  // so a date range would be meaningless for it.
  if (spec.dateColumn && from) {
    where.push(`${spec.dateColumn} >= ?`);
    binds.push(from);
  }
  if (spec.dateColumn && to) {
    where.push(`${spec.dateColumn} <= ?`);
    binds.push(to);
  }
  if (branchId) {
    where.push("r.branch_id = ?");
    binds.push(branchId);
  }
  if (venueId) {
    where.push("(r.venue_id = ? OR r.venue_id IN (SELECT id FROM vp_venues WHERE merged_into_id = ?))");
    binds.push(venueId, venueId);
  }

  const rows = await all(
    env,
    `SELECT r.id, r.reference, r.status, r.due_date, r.invoice_number, r.invoice_date,
            r.requested_pence, r.approved_pence, r.paid_pence, r.submitted_at,
            r.first_name, r.last_name, v.name AS venue_name, b.name AS branch_name
       FROM vp_requests r
       LEFT JOIN vp_venues v   ON v.id = r.venue_id
       LEFT JOIN vp_branches b ON b.id = r.branch_id
      WHERE ${where.join(" AND ")}
      ORDER BY COALESCE(r.due_date, r.invoice_date, substr(r.submitted_at, 1, 10)) DESC
      LIMIT ?`,
    ...binds, limit + 1
  );

  const amountOf = (r) => {
    if (spec.amount === "outstanding") return Number(r.approved_pence || 0) - Number(r.paid_pence || 0);
    if (spec.amount === "paid") return Number(r.paid_pence || 0);
    return Number(r.requested_pence || 0);
  };

  const lines = rows.slice(0, limit).map((r) => ({
    kind: "request",
    requestId: r.id,
    reference: r.reference,
    status: r.status,
    statusLabel: REQUEST_STATUS_LABELS[r.status] || r.status,
    amountPence: amountOf(r),
    date: r.due_date || r.invoice_date || (r.submitted_at || "").slice(0, 10),
    dueDate: r.due_date,
    dueIndicator: dueIndicator(r.status, r.due_date, 7),
    venueName: r.venue_name || "",
    branchName: r.branch_name || "",
    invoiceNumber: r.invoice_number || "",
    requestorName: `${r.first_name} ${r.last_name}`.trim(),
    requestedPence: Number(r.requested_pence || 0),
    approvedPence: r.approved_pence === null ? null : Number(r.approved_pence),
    paidPence: Number(r.paid_pence || 0)
  }));

  return {
    metric,
    label: spec.label,
    from: spec.dateColumn ? from : null,
    to: spec.dateColumn ? to : null,
    asAt: spec.dateColumn ? null : today(),
    totalPence: lines.reduce((t, l) => t + l.amountPence, 0),
    count: lines.length,
    rows: lines,
    truncated: rows.length > limit
  };
}
