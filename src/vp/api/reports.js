/**
 * The finance dashboard and its exports. Admin only — adminRoutes has already
 * checked the session before calling in here.
 *
 * Three routes do all of it:
 *   GET /api/vp/admin/dashboard        the whole page, in one response
 *   GET /api/vp/admin/reports/drill    the lines behind any one figure
 *   GET /api/vp/admin/reports/export   the same, as CSV
 *
 * The dashboard is a single response on purpose. Ten sections fetched
 * separately would make ten round trips on a phone and could disagree with
 * each other if a payment landed between two of them; built together, every
 * figure on the screen is as at the same instant.
 */
import { json } from "../../util.js";
import { queryOf } from "../router.js";
import { UserError } from "../errors.js";
import { audit, adminActor } from "../audit.js";
import { buildDashboard } from "../reports/dashboard.js";
import { drill, DRILL_METRICS, metricLabel } from "../reports/drill.js";
import {
  byBranch, byVenue, loadLedger, monthlyBreakdown, summarise, DATE_FIELDS
} from "../reports/engine.js";
import { resolvePeriod } from "../reports/period.js";
import {
  breakdownCsv, csvResponse, drillCsv, groupCsv, ledgerCsv
} from "../reports/csv.js";

/** The filters every report route understands, read once. */
function readQuery(url, settings) {
  const q = queryOf(url);
  const period = resolvePeriod(q, { startMonth: settings.financialYearStartMonth || 1 });
  return {
    q,
    period,
    branchId: q.branchId || "",
    venueId: q.venueId || "",
    dateField: DATE_FIELDS[q.dateField] ? q.dateField : "effective"
  };
}

export async function reportRoutes(request, env, url, pathname, method, { admin, settings }) {
  if (method !== "GET") return null;

  if (pathname === "/api/vp/admin/dashboard") {
    const dashboard = await buildDashboard(env, queryOf(url), settings);
    return json(dashboard);
  }

  if (pathname === "/api/vp/admin/reports/drill") {
    const { q, period, branchId, venueId, dateField } = readQuery(url, settings);
    const metric = String(q.metric || "");
    if (!DRILL_METRICS.includes(metric)) {
      throw new UserError(`There's nothing to show for "${metric}".`);
    }
    // A drill-down may ask for one month rather than the whole period, which
    // is what clicking a cell in the 12-month table does.
    const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || "") ? q.from : period.from;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || "") ? q.to : period.to;

    const result = await drill(env, {
      metric, from, to, branchId, venueId, dateField,
      limit: Math.min(2000, Math.max(1, Number(q.limit) || 500))
    });
    if (q.format === "csv") {
      return csvResponse(
        drillCsv(result, { filters: { branch: branchId, venue: venueId } }),
        `venue-payments-${metric}`
      );
    }
    return json({ ...result, metricLabel: metricLabel(metric), period: { from, to } });
  }

  if (pathname === "/api/vp/admin/reports/export") {
    const { q, period, branchId, venueId, dateField } = readQuery(url, settings);
    const what = String(q.what || "breakdown");
    const filters = { branch: branchId, venue: venueId, grouping: DATE_FIELDS[dateField].label };
    const common = { from: period.from, to: period.to, branchId, venueId, dateField };

    let body;
    let name;
    if (what === "breakdown") {
      const breakdown = await monthlyBreakdown(env, {
        endKey: period.to.slice(0, 7),
        months: Math.min(36, Math.max(1, Number(q.months) || 12)),
        branchId, venueId
      });
      body = breakdownCsv(breakdown, { period, filters, showBalances: dateField === "effective" });
      name = "venue-payments-breakdown";
    } else if (what === "branches") {
      body = groupCsv(byBranch(await loadLedger(env, { ...common, branchId: "" })), {
        title: "Venue payments — spending by branch", period, filters, nameHeading: "Branch"
      });
      name = "venue-payments-by-branch";
    } else if (what === "venues") {
      body = groupCsv(byVenue(await loadLedger(env, { ...common, venueId: "" }), 1000), {
        title: "Venue payments — spending by venue", period, filters, nameHeading: "Venue"
      });
      name = "venue-payments-by-venue";
    } else if (what === "ledger") {
      body = ledgerCsv(await loadLedger(env, common), { period, filters });
      name = "venue-payments-ledger";
    } else {
      throw new UserError("There's no export of that kind.");
    }

    await audit(env, {
      actor: adminActor(admin, request),
      action: "report.exported",
      entityType: "report",
      summary: `${admin.name} exported the ${what} report for ${period.label}`
    });
    return csvResponse(body, name);
  }

  // A plain figures endpoint, for anything that wants the totals without the
  // whole dashboard — the monthly chart on a phone, for instance.
  if (pathname === "/api/vp/admin/reports/summary") {
    const { period, branchId, venueId, dateField } = readQuery(url, settings);
    const rows = await loadLedger(env, {
      from: period.from, to: period.to, branchId, venueId, dateField
    });
    return json({ period, totals: summarise(rows) });
  }

  return null;
}
