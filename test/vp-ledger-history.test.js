/**
 * The ledger identities, checked against two years of generated history.
 *
 * In its own file because the history is seeded once, in a file-level
 * beforeAll: several thousand rows per test would make the suite slow, and the
 * test pool's per-suite storage stacking cannot unwind a write that large from
 * inside a nested suite.
 *
 * What these assert is the property the whole dashboard depends on — that the
 * ledger and the live request rows are two independent routes to the same
 * figures. If a service ever forgets to write a ledger line, the arithmetic
 * here stops agreeing and one of these fails.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { resetDatabase } from "./helpers.js";
import { balancesAsAt, loadLedger, monthlyBreakdown, summarise } from "../src/vp/reports/engine.js";
import { buildDashboard } from "../src/vp/reports/dashboard.js";
import { drill } from "../src/vp/reports/drill.js";
import { defaultSettings } from "../src/vp/settings.js";
import { generateDemoData } from "../scripts/vp-demo-data.mjs";

const SETTINGS = { ...defaultSettings({}), financialYearStartMonth: 1, dueSoonDays: 7 };

let summary;

beforeAll(async () => {
  await resetDatabase();
  const generated = generateDemoData({
    branches: ["Peckham", "Croydon", "Woolwich", "Lewisham"],
    endDate: "2026-03-05",
    months: 24,
    seed: 20260305,
    // Fewer per month than the demo script uses. The identities under test are
    // properties of the ledger, not of its size, and a snapshot of several
    // thousand rows makes the test pool's isolated storage fall over.
    perMonth: [4, 7]
  });
  summary = generated.summary;
  // In chunks, because a batch of several thousand statements is unkind.
  for (let i = 0; i < generated.statements.length; i += 100) {
    await env.DB.batch(generated.statements.slice(i, i + 100).map((sql) => env.DB.prepare(sql)));
  }
});


describe("two years of history", () => {

  it("generates a believable spread of requests", () => {
    expect(summary.requests).toBeGreaterThan(80);
    expect(summary.paid).toBeGreaterThan(40);
    expect(summary.submitted + summary.approved + summary.partiallyPaid).toBeGreaterThan(2);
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

