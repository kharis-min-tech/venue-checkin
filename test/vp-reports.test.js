/**
 * The reporting engine and the finance dashboard.
 *
 * Two halves. The first builds a small history by hand, so every figure can
 * be checked against an amount written out in the test. The second runs the
 * demo generator's two years of history and asserts the identities the whole
 * dashboard rests on — the ones that make a closing balance equal the next
 * opening balance without a reconciliation step.
 *
 * Ported from the reference's tests/reports.test.ts.
 */
import { describe, it, expect, beforeEach, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { resetDatabase, resetOrgCounter, seedOrg } from "./helpers.js";
import { uuid } from "../src/vp/db.js";
import { nowISO } from "../src/util.js";
import { newAccessToken } from "../src/vp/tokens.js";
import {
  balancesAsAt, byBranch, byVenue, loadLedger, monthlyBreakdown, monthlySeries, summarise
} from "../src/vp/reports/engine.js";
import {
  ageBucket, financialYear, monthsEnding, previousYearPeriod, resolvePeriod,
  sameDayLastYear, shiftMonth, yearToDate
} from "../src/vp/reports/period.js";
import { buildDashboard } from "../src/vp/reports/dashboard.js";
import { drill, DRILL_METRICS } from "../src/vp/reports/drill.js";
import { defaultSettings } from "../src/vp/settings.js";
import { breakdownCsv, cell, csvResponse } from "../src/vp/reports/csv.js";
import { generateDemoData } from "../scripts/vp-demo-data.mjs";

const SETTINGS = { ...defaultSettings({}), financialYearStartMonth: 1, dueSoonDays: 7 };

// ───────────────────────── period arithmetic ─────────────────────────

describe("periods", () => {
  it("walks months without drifting across year ends", () => {
    expect(shiftMonth("2026-01", -2)).toBe("2025-11");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(monthsEnding("2026-03", 4)).toEqual(["2025-12", "2026-01", "2026-02", "2026-03"]);
  });

  it("clamps 29 February when going back a year", () => {
    expect(sameDayLastYear("2024-02-29")).toBe("2023-02-28");
    expect(sameDayLastYear("2026-03-05")).toBe("2025-03-05");
  });

  it("handles a financial year that doesn't start in January", () => {
    const calendar = financialYear("2026-03-05", 1);
    expect(calendar.from).toBe("2026-01-01");
    expect(calendar.to).toBe("2026-12-31");
    expect(calendar.label).toBe("2026");

    const april = financialYear("2026-03-05", 4);
    expect(april.from).toBe("2025-04-01");
    expect(april.to).toBe("2026-03-31");
    expect(april.label).toBe("2025/26");

    // A date after the start month belongs to the year that has just begun.
    expect(financialYear("2026-04-01", 4).from).toBe("2026-04-01");
  });

  it("compares with the same stretch a year earlier, not the previous period", () => {
    const period = { from: "2026-03-01", to: "2026-03-31" };
    expect(previousYearPeriod(period)).toMatchObject({ from: "2025-03-01", to: "2025-03-31" });
  });

  it("falls back to the year to date when the query is nonsense", () => {
    const ytd = yearToDate("2026-03-05", 1);
    expect(resolvePeriod({ period: "banana" }, { startMonth: 1, on: "2026-03-05" }))
      .toMatchObject({ key: "ytd", from: ytd.from, to: "2026-03-05" });
    expect(resolvePeriod({ period: "custom", from: "2026-05-01", to: "2026-04-01" }, { on: "2026-03-05" }).key)
      .toBe("ytd");
  });

  it("buckets due dates by how close they are", () => {
    const on = "2026-03-05";
    expect(ageBucket("2026-01-01", on)).toBe("overdue_60");
    expect(ageBucket("2026-02-01", on)).toBe("overdue_30");
    expect(ageBucket("2026-03-01", on)).toBe("overdue_0");
    expect(ageBucket("2026-03-10", on)).toBe("due_7");
    expect(ageBucket("2026-03-25", on)).toBe("due_30");
    expect(ageBucket("2026-09-01", on)).toBe("due_later");
    expect(ageBucket(null, on)).toBe("no_date");
  });
});

// ───────────────────────── a history built by hand ─────────────────────────

let org;
let refCounter = 0;

/** A request plus the ledger lines that go with it, dated as given. */
async function addHistory({
  requested, approved = null, payments = [], requestedOn, approvedOn = null,
  status, dueDate = null, branchId = null, venueId = null, cancelledUnpaid = 0
}) {
  const id = uuid();
  const at = nowISO();
  refCounter++;
  const reference = `VPR-${requestedOn.slice(0, 4)}-${String(refCounter).padStart(5, "0")}`;
  const paid = payments.reduce((t, p) => t + p.amount, 0);

  await env.DB.prepare(
    `INSERT INTO vp_requests
       (id, reference, access_token, status, first_name, last_name, email,
        branch_id, venue_id, invoice_number, invoice_date, due_date, currency_code,
        invoice_total_pence, requested_pence, approved_pence, paid_pence,
        submitted_at, approved_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'Test', 'Requestor', 'test@example.org', ?, ?, ?, ?, ?, 'GBP',
             ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, reference, newAccessToken(), status,
    branchId || org.branchId, venueId || org.venueId,
    `INV-${refCounter}`, requestedOn, dueDate,
    Math.max(requested, approved || 0), requested, approved, paid,
    `${requestedOn}T10:00:00.000Z`, approvedOn ? `${approvedOn}T10:00:00.000Z` : null, at, at
  ).run();

  const ledger = (type, amount, effective) =>
    env.DB.prepare(
      `INSERT INTO vp_ledger
         (id, type, request_id, branch_id, venue_id, currency_code, amount_pence,
          effective_date, occurred_at, actor_name)
       VALUES (?, ?, ?, ?, ?, 'GBP', ?, ?, ?, 'Test Admin')`
    ).bind(uuid(), type, id, branchId || org.branchId, venueId || org.venueId, amount, effective, at);

  const statements = [ledger("REQUESTED", requested, requestedOn)];
  if (approved !== null && approvedOn) {
    statements.push(ledger("REQUEST_WITHDRAWN", -requested, approvedOn));
    statements.push(ledger("APPROVED", approved, approvedOn));
  }
  for (const p of payments) statements.push(ledger("PAYMENT", p.amount, p.on));
  if (cancelledUnpaid) statements.push(ledger("COMMITMENT_CANCELLED", -cancelledUnpaid, approvedOn));
  await env.DB.batch(statements);
  return { id, reference };
}

describe("the ledger adds up", () => {
  beforeEach(async () => {
    await resetDatabase();
    resetOrgCounter();
    org = await seedOrg();
    refCounter = 0;
    // January: £1,000 requested, £900 approved, £400 paid.
    await addHistory({
      requested: 100000, approved: 90000, payments: [{ amount: 40000, on: "2026-01-20" }],
      requestedOn: "2026-01-05", approvedOn: "2026-01-10", status: "PARTIALLY_PAID", dueDate: "2026-02-01"
    });
    // February: £500 requested, £500 approved, paid in full.
    await addHistory({
      requested: 50000, approved: 50000, payments: [{ amount: 50000, on: "2026-02-15" }],
      requestedOn: "2026-02-02", approvedOn: "2026-02-05", status: "PAID", dueDate: "2026-02-28"
    });
    // March: £300 requested, still waiting.
    await addHistory({
      requested: 30000, requestedOn: "2026-03-01", status: "SUBMITTED", dueDate: "2026-03-31"
    });
  });

  it("sums a window the way the cards do", async () => {
    const jan = summarise(await loadLedger(env, { from: "2026-01-01", to: "2026-01-31" }));
    expect(jan.requested).toBe(100000);
    expect(jan.approved).toBe(90000);
    expect(jan.netPaid).toBe(40000);
    // Pipeline: £1,000 in, £1,000 out when it was decided.
    expect(jan.awaitingChange).toBe(0);
    // Owed at the end of January: £900 approved less £400 paid.
    expect(jan.committedChange).toBe(50000);
  });

  it("gives balances as at a date, from every line before it", async () => {
    const endJan = await balancesAsAt(env, "2026-01-31");
    expect(endJan.outstandingPence).toBe(50000);
    expect(endJan.awaitingPence).toBe(0);

    const endFeb = await balancesAsAt(env, "2026-02-28");
    expect(endFeb.outstandingPence).toBe(50000); // Feb's £500 approved and paid, so no change
    expect(endFeb.paidToDatePence).toBe(90000);

    const endMar = await balancesAsAt(env, "2026-03-31");
    expect(endMar.outstandingPence).toBe(50000);
    expect(endMar.awaitingPence).toBe(30000); // March's £300 still undecided
  });

  it("makes each month's closing balance the next month's opening balance", async () => {
    const breakdown = await monthlyBreakdown(env, { endKey: "2026-04", months: 6 });
    expect(breakdown.balancesChain).toBe(true);
    for (let i = 1; i < breakdown.months.length; i++) {
      expect(breakdown.months[i].openingPence).toBe(breakdown.months[i - 1].closingPence);
    }
    const jan = breakdown.months.find((m) => m.key === "2026-01");
    expect(jan.openingPence).toBe(0);
    expect(jan.closingPence).toBe(50000);
    const feb = breakdown.months.find((m) => m.key === "2026-02");
    expect(feb.openingPence).toBe(50000);
    expect(feb.closingPence).toBe(50000);
    expect(breakdown.closingPence).toBe(50000);
  });

  it("puts a backdated correction in the month it belongs to", async () => {
    const requestId = (await env.DB.prepare(`SELECT id FROM vp_requests WHERE reference LIKE 'VPR-2026-00002'`).first()).id;
    await env.DB.prepare(
      `INSERT INTO vp_ledger (id, type, request_id, branch_id, venue_id, currency_code,
                              amount_pence, effective_date, occurred_at, actor_name)
       VALUES (?, 'REVERSAL', ?, ?, ?, 'GBP', -50000, '2026-02-20', ?, 'Test Admin')`
    ).bind(uuid(), requestId, org.branchId, org.venueId, nowISO()).run();

    const breakdown = await monthlyBreakdown(env, { endKey: "2026-04", months: 6 });
    const feb = breakdown.months.find((m) => m.key === "2026-02");
    // February's cash is now nil, so February owes £500 more at its close…
    expect(feb.netPaid).toBe(0);
    expect(feb.closingPence).toBe(100000);
    // …and the chain still holds, which is the point of rebuilding balances.
    expect(breakdown.balancesChain).toBe(true);
    expect(breakdown.closingPence).toBe(100000);
  });

  it("splits spend by branch and by venue", async () => {
    const second = await seedOrg({ branchName: "Croydon" });
    await addHistory({
      requested: 20000, approved: 20000, payments: [{ amount: 20000, on: "2026-01-25" }],
      requestedOn: "2026-01-15", approvedOn: "2026-01-18", status: "PAID",
      branchId: second.branchId, venueId: second.venueId
    });

    const rows = await loadLedger(env, { from: "2026-01-01", to: "2026-01-31" });
    const branches = byBranch(rows);
    expect(branches).toHaveLength(2);
    expect(branches[0].netPaid).toBe(40000); // Peckham paid most
    expect(branches.reduce((t, b) => t + b.netPaid, 0)).toBe(60000);

    const venues = byVenue(rows, 10);
    expect(venues.reduce((t, v) => t + v.netPaid, 0)).toBe(60000);
  });

  it("rolls a merged venue's spend up to the surviving venue", async () => {
    const other = await seedOrg({ branchName: "Woolwich" });
    await addHistory({
      requested: 25000, approved: 25000, payments: [{ amount: 25000, on: "2026-01-28" }],
      requestedOn: "2026-01-20", approvedOn: "2026-01-22", status: "PAID", venueId: other.venueId
    });
    // The second venue turns out to be the same place as the first.
    await env.DB.prepare(`UPDATE vp_venues SET status = 'MERGED', merged_into_id = ? WHERE id = ?`)
      .bind(org.venueId, other.venueId).run();

    const rows = await loadLedger(env, { from: "2026-01-01", to: "2026-01-31" });
    const venues = byVenue(rows, 10);
    // One venue now, with both sets of payments under it.
    expect(venues).toHaveLength(1);
    expect(venues[0].netPaid).toBe(65000);
  });

  it("groups by invoice date as well as by when it took effect", async () => {
    // An invoice dated December, submitted and approved in January.
    await env.DB.prepare(`UPDATE vp_requests SET invoice_date = '2025-12-20' WHERE reference = 'VPR-2026-00001'`).run();

    const byEffect = summarise(await loadLedger(env, { from: "2026-01-01", to: "2026-01-31", dateField: "effective" }));
    const byInvoice = summarise(await loadLedger(env, { from: "2026-01-01", to: "2026-01-31", dateField: "invoice" }));
    expect(byEffect.approved).toBe(90000);
    expect(byInvoice.approved).toBe(0); // it belongs to December on that view

    const december = summarise(await loadLedger(env, { from: "2025-12-01", to: "2025-12-31", dateField: "invoice" }));
    expect(december.approved).toBe(90000);
  });

  it("drills into every figure, and the lines add to the figure", async () => {
    const period = { from: "2026-01-01", to: "2026-03-31" };
    const totals = summarise(await loadLedger(env, period));

    const requested = await drill(env, { metric: "requested", ...period });
    expect(requested.totalPence).toBe(totals.requested);
    expect(requested.rows).toHaveLength(3);

    const paid = await drill(env, { metric: "netpaid", ...period });
    expect(paid.totalPence).toBe(totals.netPaid);

    const outstanding = await drill(env, { metric: "outstanding", ...period });
    expect(outstanding.totalPence).toBe(50000);
    expect(outstanding.rows.every((r) => ["APPROVED", "PARTIALLY_PAID"].includes(r.status))).toBe(true);

    const awaiting = await drill(env, { metric: "awaiting", ...period });
    expect(awaiting.totalPence).toBe(30000);

    // Every metric the dashboard links to answers without erroring.
    for (const metric of DRILL_METRICS) {
      const result = await drill(env, { metric, ...period });
      expect(result.unknown).toBeUndefined();
      expect(Array.isArray(result.rows)).toBe(true);
    }
    expect((await drill(env, { metric: "nonsense", ...period })).unknown).toBe(true);
  });

  it("builds the dashboard with every section present", async () => {
    const dash = await buildDashboard(env, { period: "custom", from: "2026-01-01", to: "2026-03-31" }, SETTINGS);

    expect(dash.summary.map((c) => c.metric)).toEqual(["received", "approved", "netpaid", "outstanding", "awaiting"]);
    expect(dash.summary.find((c) => c.metric === "received").totalPence).toBe(180000);
    expect(dash.summary.find((c) => c.metric === "outstanding").totalPence).toBe(50000);
    expect(dash.trends.months).toHaveLength(12);
    expect(dash.breakdown.months).toHaveLength(12);
    expect(dash.breakdown.showBalances).toBe(true);
    expect(dash.byBranch.length).toBeGreaterThan(0);
    expect(dash.byVenue.length).toBeGreaterThan(0);
    expect(dash.outstanding.buckets.length).toBeGreaterThan(0);
    expect(dash.yearOnYear).toHaveLength(3);
    expect(dash.recent.length).toBeGreaterThan(0);
    expect(dash.attention.awaitingReview).toBe(1);
  });

  it("hides the balance columns when grouping by a date a balance can't follow", async () => {
    const dash = await buildDashboard(
      env, { period: "custom", from: "2026-01-01", to: "2026-03-31", dateField: "invoice" }, SETTINGS
    );
    expect(dash.breakdown.showBalances).toBe(false);
    expect(dash.period.dateFieldLabel).toBe("Invoice date");
  });
});

// ───────────────────── two years of generated history ─────────────────────

describe("two years of history", () => {
  let summary;

  beforeAll(async () => {
    await resetDatabase();
    const generated = generateDemoData({
      branches: ["Peckham", "Croydon", "Woolwich", "Lewisham"],
      endDate: "2026-03-05",
      months: 24,
      seed: 20260305
    });
    summary = generated.summary;
    // In chunks, because a batch of several thousand statements is unkind.
    for (let i = 0; i < generated.statements.length; i += 100) {
      await env.DB.batch(generated.statements.slice(i, i + 100).map((sql) => env.DB.prepare(sql)));
    }
  });

  it("generates a believable spread of requests", () => {
    expect(summary.requests).toBeGreaterThan(200);
    expect(summary.paid).toBeGreaterThan(100);
    expect(summary.submitted + summary.approved + summary.partiallyPaid).toBeGreaterThan(5);
    expect(summary.rejected).toBeGreaterThan(0);
    expect(summary.cancelled).toBeGreaterThan(0);
  });

  it("keeps the balance chain intact across 24 months", async () => {
    const breakdown = await monthlyBreakdown(env, { endKey: "2026-03", months: 24 });
    expect(breakdown.balancesChain).toBe(true);
    expect(breakdown.months).toHaveLength(24);
    for (let i = 1; i < breakdown.months.length; i++) {
      expect(breakdown.months[i].openingPence).toBe(breakdown.months[i - 1].closingPence);
    }
  });

  it("agrees with the request table on what is still owed", async () => {
    const asAt = await balancesAsAt(env, "2026-03-05");
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(approved_pence - paid_pence), 0) AS v
         FROM vp_requests WHERE status IN ('APPROVED','PARTIALLY_PAID')`
    ).first();
    // The ledger's outstanding figure and the live request rows are two
    // independent routes to the same number. If they disagree, a ledger line
    // is missing somewhere.
    expect(asAt.outstandingPence).toBe(Number(row.v));
  });

  it("agrees with the request table on what is awaiting a decision", async () => {
    const asAt = await balancesAsAt(env, "2026-03-05");
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(requested_pence), 0) AS v
         FROM vp_requests WHERE status IN ('SUBMITTED','UNDER_REVIEW','INFORMATION_REQUIRED')`
    ).first();
    expect(asAt.awaitingPence).toBe(Number(row.v));
  });

  it("agrees with the payments table on cash out", async () => {
    const all = summarise(await loadLedger(env, { from: "2000-01-01", to: "2026-03-05" }));
    const row = await env.DB.prepare(`SELECT COALESCE(SUM(amount_pence), 0) AS v FROM vp_payments`).first();
    expect(all.netPaid).toBe(Number(row.v));
  });

  it("totals the 12-month breakdown to the same figures as the cards", async () => {
    const breakdown = await monthlyBreakdown(env, { endKey: "2026-03", months: 12 });
    const window = summarise(
      await loadLedger(env, { from: breakdown.windowFrom, to: breakdown.windowTo })
    );
    expect(breakdown.totals.requested).toBe(window.requested);
    expect(breakdown.totals.approved).toBe(window.approved);
    expect(breakdown.totals.netPaid).toBe(window.netPaid);
  });

  it("drills into a month and the lines add to that month's figure", async () => {
    const breakdown = await monthlyBreakdown(env, { endKey: "2026-03", months: 12 });
    for (const month of breakdown.months.slice(0, 4)) {
      const paid = await drill(env, { metric: "netpaid", from: month.range.from, to: month.range.to });
      expect(paid.totalPence).toBe(month.netPaid);
      const approved = await drill(env, { metric: "approved", from: month.range.from, to: month.range.to });
      expect(approved.totalPence).toBe(month.approved);
    }
  });

  it("renders the dashboard over the whole span", async () => {
    const dash = await buildDashboard(env, { period: "12m" }, SETTINGS);
    expect(dash.breakdown.balancesChain).toBe(true);
    expect(dash.byBranch.length).toBe(4);
    expect(dash.byVenue.length).toBeGreaterThan(1);
    expect(dash.trends.months.reduce((t, m) => t + m.paidPence, 0)).toBeGreaterThan(0);
    expect(dash.yearOnYear.filter((y) => y.paidPence > 0).length).toBeGreaterThanOrEqual(2);
  });

  it("filters by branch without changing the comparison between branches", async () => {
    const branch = await env.DB.prepare(`SELECT id, name FROM vp_branches ORDER BY name LIMIT 1`).first();
    const dash = await buildDashboard(env, { period: "12m", branchId: branch.id }, SETTINGS);
    // The cards narrow to that branch…
    const scoped = summarise(
      await loadLedger(env, { from: dash.period.from, to: dash.period.to, branchId: branch.id })
    );
    expect(dash.summary.find((c) => c.metric === "netpaid").totalPence).toBe(scoped.netPaid);
    // …but the branch table still shows all four, so it can be compared.
    expect(dash.byBranch.length).toBe(4);
  });
});

// ───────────────────────────── CSV exports ─────────────────────────────

describe("CSV exports", () => {
  it("stops a spreadsheet treating a venue name as a formula", () => {
    // A venue added by a member of the public is untrusted text. Excel would
    // run the first of these as a formula when the file is opened.
    expect(cell("=cmd|' /C calc'!A0")).toBe("\"'=cmd|' /C calc'!A0\"");
    expect(cell("+44 20 7000 0000")).toBe(`"'+44 20 7000 0000"`);
    expect(cell("-100")).toBe(`"'-100"`);
    expect(cell("@SUM(A1:A9)")).toBe(`"'@SUM(A1:A9)"`);
    // Ordinary text is left exactly as it is.
    expect(cell("Riverside Community Hall")).toBe("Riverside Community Hall");
    expect(cell("Hall, Main Road")).toBe('"Hall, Main Road"');
    expect(cell('He said "no"')).toBe('"He said ""no"""');
    expect(cell(null)).toBe("");
  });

  it("writes a breakdown a spreadsheet can total", async () => {
    await resetDatabase();
    resetOrgCounter();
    org = await seedOrg();
    refCounter = 0;
    await addHistory({
      requested: 100000, approved: 90000, payments: [{ amount: 40000, on: "2026-01-20" }],
      requestedOn: "2026-01-05", approvedOn: "2026-01-10", status: "PARTIALLY_PAID"
    });
    const breakdown = await monthlyBreakdown(env, { endKey: "2026-03", months: 3 });
    const csv = breakdownCsv(breakdown, { period: { label: "Test", from: "2026-01-01", to: "2026-03-31" } });

    expect(csv.startsWith("﻿")).toBe(true); // so Excel reads the UTF-8
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toContain("12-month breakdown");
    expect(lines.some((l) => l.startsWith("Jan 2026"))).toBe(true);
    // Pounds, not pence, and no currency symbol, so the column adds up.
    expect(csv).toContain("900.00");
    expect(lines[lines.length - 1]).toMatch(/^Total,/);
  });

  it("names the file and refuses to be cached", () => {
    const res = csvResponse("a,b\r\n", "venue-payments-breakdown");
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="venue-payments-breakdown-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});
