/**
 * CSV exports for the finance reports.
 *
 * Deliberately separate from `toCSV` in src/util.js: these files are opened in
 * Excel by people who did not create them, so a cell is neutralised when it
 * starts with a character Excel treats as the beginning of a formula. Adding
 * that to the shared helper would change the existing booking and requisition
 * exports, which are not mine to change.
 *
 * Every export carries a header row naming the period and the filters, so a
 * file found on a desktop six months later still says what it is.
 */
import { formatMoney, penceToPounds } from "../money.js";
import { formatDate } from "../dates.js";
import { monthLabel } from "./period.js";

/**
 * A cell Excel and Numbers will show as text.
 *
 * Leading =, +, -, @, tab or carriage return make a spreadsheet treat the cell
 * as a formula, which is how a venue name like "=cmd|..." becomes an attack on
 * whoever opens the file. A single quote in front stops that; the quote itself
 * isn't displayed.
 */
export function cell(value) {
  if (value === null || value === undefined) return "";
  let text = String(value);
  // A prefixed cell is quoted as well: some spreadsheets only honour the
  // apostrophe inside a quoted field and would otherwise still evaluate it.
  const prefixed = /^[=+\-@\t\r]/.test(text);
  if (prefixed) text = `'${text}`;
  if (prefixed || /[",\n\r]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Rows of arrays to CSV text, with the BOM Excel needs to read UTF-8. */
export function toCsv(rows, { bom = true } = {}) {
  const body = rows.map((row) => row.map(cell).join(",")).join("\r\n");
  return `${bom ? "﻿" : ""}${body}\r\n`;
}

/** Amounts go out as plain decimal pounds, so they sum in a spreadsheet. */
const pounds = (pence) => (pence === null || pence === undefined ? "" : penceToPounds(pence));

function titleRows({ title, period, filters = {} }) {
  const rows = [[title]];
  if (period) rows.push([`Period`, period.label || "", period.from || "", period.to || ""]);
  const named = Object.entries(filters).filter(([, v]) => v);
  if (named.length) rows.push(["Filters", ...named.map(([k, v]) => `${k}: ${v}`)]);
  rows.push([`Exported`, new Date().toISOString()]);
  rows.push([]);
  return rows;
}

/** The 12-month breakdown, balances included when they mean anything. */
export function breakdownCsv(breakdown, { period, filters, showBalances = true } = {}) {
  const head = [
    "Month",
    ...(showBalances ? ["Opening balance (£)"] : []),
    "Requested (£)", "Approved (£)", "Cancelled (£)", "Payments (£)",
    "Reversals (£)", "Adjustments (£)", "Paid net (£)",
    ...(showBalances ? ["Closing balance (£)"] : [])
  ];
  const rows = breakdown.months.map((m) => [
    monthLabel(m.key),
    ...(showBalances ? [pounds(m.openingPence)] : []),
    pounds(m.requested), pounds(m.approved), pounds(m.cancelled), pounds(m.payment),
    pounds(m.reversal), pounds(m.adjustment), pounds(m.netPaid),
    ...(showBalances ? [pounds(m.closingPence)] : [])
  ]);
  const t = breakdown.totals;
  rows.push([
    "Total",
    ...(showBalances ? [pounds(breakdown.openingPence)] : []),
    pounds(t.requested), pounds(t.approved), pounds(t.cancelled), pounds(t.payment),
    pounds(t.reversal), pounds(t.adjustment), pounds(t.netPaid),
    ...(showBalances ? [pounds(breakdown.closingPence)] : [])
  ]);
  return toCsv([...titleRows({ title: "Venue payments — 12-month breakdown", period, filters }), head, ...rows]);
}

/** Spend by branch or by venue — the same shape for both. */
export function groupCsv(groups, { title, period, filters, nameHeading = "Name" } = {}) {
  const head = [nameHeading, "Requested (£)", "Approved (£)", "Paid net (£)", "Cancelled (£)"];
  const rows = groups.map((g) => [
    g.name, pounds(g.requested), pounds(g.approved), pounds(g.netPaid), pounds(g.cancelled)
  ]);
  rows.push([
    "Total",
    pounds(groups.reduce((t, g) => t + g.requested, 0)),
    pounds(groups.reduce((t, g) => t + g.approved, 0)),
    pounds(groups.reduce((t, g) => t + g.netPaid, 0)),
    pounds(groups.reduce((t, g) => t + g.cancelled, 0))
  ]);
  return toCsv([...titleRows({ title, period, filters }), head, ...rows]);
}

/** A drill-down: the lines behind one figure. */
export function drillCsv(result, { filters } = {}) {
  const isLedger = result.rows.some((r) => r.kind === "ledger");
  const head = isLedger
    ? ["Date", "Reference", "Type", "Amount (£)", "Venue", "Branch", "Invoice number", "Requested by", "Recorded by", "Note"]
    : ["Due date", "Reference", "Status", "Amount (£)", "Venue", "Branch", "Invoice number", "Requested by", "Requested (£)", "Approved (£)", "Paid (£)"];
  const rows = result.rows.map((r) =>
    isLedger
      ? [r.date, r.reference, r.type, pounds(r.amountPence), r.venueName, r.branchName,
         r.invoiceNumber, r.requestorName, r.actorName, r.note]
      : [r.dueDate || "", r.reference, r.statusLabel, pounds(r.amountPence), r.venueName, r.branchName,
         r.invoiceNumber, r.requestorName, pounds(r.requestedPence), pounds(r.approvedPence), pounds(r.paidPence)]
  );
  rows.push([]);
  rows.push(["Total", "", "", pounds(result.totalPence)]);
  if (result.truncated) rows.push([`Only the first ${result.rows.length} lines are listed.`]);
  return toCsv([
    ...titleRows({
      title: `Venue payments — ${result.label}`,
      period: { label: result.asAt ? `As at ${result.asAt}` : "", from: result.from, to: result.to },
      filters
    }),
    head, ...rows
  ]);
}

/** The review queue, as the admin list shows it. */
export function requestsCsv(rows, { title = "Venue payments — requests", period, filters } = {}) {
  const head = [
    "Reference", "Status", "Submitted", "Requested by", "Email", "Branch", "Department",
    "Venue", "Event", "Booking from", "Booking to", "Invoice number", "Invoice date", "Due date",
    "Invoice total (£)", "Requested (£)", "Approved (£)", "Paid (£)", "Outstanding (£)",
    "Approved by", "Duplicate check"
  ];
  const body = rows.map((r) => [
    r.reference, r.statusLabel || r.status, r.submittedAt ? r.submittedAt.slice(0, 10) : "",
    (r.requestor && r.requestor.name) || r.requestorName || "", (r.requestor && r.requestor.email) || r.email || "", r.branchName, r.departmentName,
    r.venueName, r.eventName, r.bookingStartDate, r.bookingEndDate,
    r.invoiceNumber, r.invoiceDate, r.dueDate,
    pounds(r.invoiceTotalPence), pounds(r.requestedPence), pounds(r.approvedPence), pounds(r.paidPence),
    pounds((r.approvedPence || 0) - (r.paidPence || 0)),
    r.approvedBy || "", r.duplicateState === "FLAGGED" ? "Flagged" : ""
  ]);
  body.push([]);
  body.push(["Total", "", "", "", "", "", "", "", "", "", "", "", "", "",
    pounds(rows.reduce((t, r) => t + (r.invoiceTotalPence || 0), 0)),
    pounds(rows.reduce((t, r) => t + (r.requestedPence || 0), 0)),
    pounds(rows.reduce((t, r) => t + (r.approvedPence || 0), 0)),
    pounds(rows.reduce((t, r) => t + (r.paidPence || 0), 0))
  ]);
  return toCsv([...titleRows({ title, period, filters }), head, ...body]);
}

/** Every payment, reversal and adjustment in a period. */
export function paymentsCsv(rows, { period, filters } = {}) {
  const head = [
    "Payment date", "Reference", "Kind", "Amount (£)", "Method", "Transaction reference",
    "Venue", "Branch", "Recorded by", "Recorded at", "Reason"
  ];
  const body = rows.map((p) => [
    p.paymentDate, p.reference, p.kind, pounds(p.amountPence), p.methodLabel || p.method,
    p.transactionReference || "", p.venueName || "", p.branchName || "",
    p.recordedBy, p.recordedAt, p.reason || ""
  ]);
  body.push([]);
  body.push(["Total", "", "", pounds(rows.reduce((t, p) => t + p.amountPence, 0))]);
  return toCsv([...titleRows({ title: "Venue payments — payments", period, filters }), head, ...body]);
}

/** The raw ledger, for anybody who wants to check the arithmetic themselves. */
export function ledgerCsv(rows, { period, filters } = {}) {
  const head = [
    "Effective date", "Recorded at", "Type", "Reference", "Amount (£)",
    "Venue", "Branch", "Invoice number", "Recorded by", "Note"
  ];
  const body = rows.map((l) => [
    l.effective_date, l.occurred_at, l.type, l.reference, pounds(l.amountPence),
    l.venue_name || "", l.branch_name || "", l.invoice_number || "", l.actor_name || "", l.note || ""
  ]);
  body.push([]);
  body.push(["Net", "", "", "", pounds(rows.reduce((t, l) => t + l.amountPence, 0))]);
  return toCsv([...titleRows({ title: "Venue payments — ledger", period, filters }), head, ...body]);
}

/** The audit log. */
export function auditCsv(rows, { period, filters } = {}) {
  const head = ["When", "Who", "Role", "Action", "Reference", "What happened", "IP"];
  const body = rows.map((a) => [
    a.createdAt, a.actorName || "", a.actorKind, a.action, a.requestReference || "", a.summary || "", a.ip || ""
  ]);
  return toCsv([...titleRows({ title: "Venue payments — audit log", period, filters }), head, ...body]);
}

/** A download response with a filename nobody has to rename. */
export function csvResponse(body, name) {
  const stamp = new Date().toISOString().slice(0, 10);
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}-${stamp}.csv"`,
      "Cache-Control": "no-store"
    }
  });
}

export { formatDate, formatMoney };
