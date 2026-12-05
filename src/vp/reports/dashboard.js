/**
 * The finance dashboard — the admin home page. Ported from the reference's
 * src/app/admin/(protected)/page.tsx, which assembles ten sections from the
 * ledger.
 *
 * Everything is driven by the URL query, so a particular view can be
 * bookmarked or pasted into an email and come back the same. Every figure
 * carries the parameters needed to drill into the lines behind it (see
 * drill.js), because a total nobody can check is a total nobody trusts.
 */
import { all, first } from "../db.js";
import { dueIndicator, today } from "../dates.js";
import { REQUEST_STATUS_LABELS } from "../labels.js";
import {
  AGE_BUCKETS, ageBucket, financialYear, monthLabel, monthRange, monthsEnding,
  previousYearPeriod, resolvePeriod, shiftYear, yearToDate
} from "./period.js";
import {
  DATE_FIELDS, balancesAsAt, byBranch, byVenue, loadLedger, monthlyBreakdown,
  monthlySeries, summarise
} from "./engine.js";

/**
 * query: { period, from, to, month, branchId, venueId, dateField, months }
 * Unknown or malformed values fall back to a sensible default rather than
 * erroring — a dashboard should always render.
 */
export async function buildDashboard(env, query, settings) {
  const on = today();
  const startMonth = settings.financialYearStartMonth || 1;
  const period = resolvePeriod(query, { startMonth, on });
  const comparison = previousYearPeriod(period);
  const branchId = String(query.branchId || "");
  const venueId = String(query.venueId || "");
  const dateField = DATE_FIELDS[query.dateField] ? String(query.dateField) : "effective";
  const filters = { branchId, venueId, dateField };
  const dueSoonDays = settings.dueSoonDays || 7;

  const endKey = period.to.slice(0, 7);
  const trendMonths = monthsEnding(endKey, 12);

  const [
    current, previous, openingBalances, closingBalances,
    breakdown, trendRows, ytdRows, fyRows,
    outstandingRows, upcoming, recent, branches, venues, counts,
    allBranchRows, allVenueRows
  ] = await Promise.all([
    loadLedger(env, { from: period.from, to: period.to, ...filters }).then(summarise),
    loadLedger(env, { from: comparison.from, to: comparison.to, ...filters }).then(summarise),
    balancesAsAt(env, previousDay(period.from), { branchId, venueId }),
    balancesAsAt(env, period.to, { branchId, venueId }),
    monthlyBreakdown(env, { endKey, months: 12, branchId, venueId }),
    loadLedger(env, { from: monthRange(trendMonths[0]).from, to: monthRange(endKey).to, ...filters }),
    loadLedger(env, { ...yearToDate(on, startMonth), ...filters }),
    loadLedger(env, { ...financialYear(on, startMonth), ...filters }),
    loadOutstanding(env, { branchId, venueId }),
    loadUpcoming(env, { branchId, venueId, dueSoonDays }),
    loadRecent(env, { branchId, venueId }),
    all(env, `SELECT id, name FROM vp_branches WHERE is_active = 1 ORDER BY name`),
    all(
      env,
      `SELECT id, name FROM vp_venues WHERE status = 'ACTIVE'
        AND id IN (SELECT DISTINCT venue_id FROM vp_requests WHERE venue_id IS NOT NULL)
        ORDER BY name LIMIT 500`
    ),
    loadCounts(env, { branchId, venueId, dueSoonDays }),
    // The "by branch" and "by venue" breakdowns deliberately ignore the
    // matching filter, so picking one branch still shows how it compares with
    // the others rather than a table of one row.
    loadLedger(env, { from: period.from, to: period.to, ...filters, branchId: "" }),
    loadLedger(env, { from: period.from, to: period.to, ...filters, venueId: "" })
  ]);

  const ytd = summarise(ytdRows);
  const fy = summarise(fyRows);

  return {
    on,
    period: { ...period, dateFieldLabel: DATE_FIELDS[dateField].label },
    comparison,
    filters: { branchId, venueId, dateField },
    options: {
      branches,
      venues,
      dateFields: Object.entries(DATE_FIELDS).map(([key, v]) => ({ key, label: v.label })),
      periods: [
        { key: "ytd", label: "Year to date" },
        { key: "fy", label: "Full financial year" },
        { key: "12m", label: "Last 12 months" },
        { key: "quarter", label: "Last 3 months" },
        { key: "month", label: "This month" },
        { key: "custom", label: "Custom dates" }
      ],
      financialYearLabel: financialYear(on, startMonth).label
    },

    // 1 — summary cards, each against the same stretch a year earlier
    summary: [
      card("received", "Requested", current.requested, previous.requested, "Submitted in this period"),
      card("approved", "Approved", current.approved, previous.approved, "Committed in this period"),
      card("netpaid", "Paid", current.netPaid, previous.netPaid, "Cash out, net of corrections"),
      {
        ...card("outstanding", "Still to pay", closingBalances.outstandingPence, null, "Approved but not yet paid"),
        comparedWith: null,
        asAt: period.to
      },
      {
        ...card("awaiting", "Awaiting a decision", closingBalances.awaitingPence, null, "Submitted, not yet approved or rejected"),
        comparedWith: null,
        asAt: period.to
      }
    ],

    // 2 — monthly trends
    trends: {
      months: monthlySeries(trendRows, trendMonths).map((m) => ({ ...m, label: monthLabel(m.key) })),
      series: [
        { key: "requestedPence", label: "Requested", colour: "requested" },
        { key: "approvedPence", label: "Approved", colour: "approved" },
        { key: "paidPence", label: "Paid", colour: "paid" }
      ]
    },

    // 3 — the 12-month breakdown, with balances rebuilt from the ledger
    breakdown: {
      ...breakdown,
      months: breakdown.months.map((m) => ({ ...m, label: monthLabel(m.key) })),
      // Balances only mean anything on the date a change took effect. Grouping
      // by invoice or booking date still gives correct activity figures, but
      // not a running balance, so the columns are hidden rather than faked.
      showBalances: dateField === "effective"
    },

    // 4 — year to date and the full year
    yearToDate: {
      label: yearToDate(on, startMonth).label,
      requestedPence: ytd.requested,
      approvedPence: ytd.approved,
      paidPence: ytd.netPaid,
      cancelledPence: ytd.cancelled,
      adjustmentsPence: ytd.reversal + ytd.adjustment,
      fullYear: {
        label: `Financial year ${financialYear(on, startMonth).label}`,
        requestedPence: fy.requested,
        approvedPence: fy.approved,
        paidPence: fy.netPaid
      }
    },

    // 5 and 6 — where the money went
    byBranch: byBranch(allBranchRows)
      .map((b) => ({ ...b, requestedPence: b.requested, approvedPence: b.approved, paidPence: b.netPaid })),
    byVenue: byVenue(allVenueRows, 10)
      .map((v) => ({ ...v, requestedPence: v.requested, approvedPence: v.approved, paidPence: v.netPaid })),

    // 7 — outstanding commitments, by how close the due date is
    outstanding: {
      totalPence: outstandingRows.reduce((t, r) => t + r.outstandingPence, 0),
      buckets: AGE_BUCKETS.map((bucket) => {
        const rows = outstandingRows.filter((r) => ageBucket(r.dueDate, on) === bucket.key);
        return {
          ...bucket,
          count: rows.length,
          totalPence: rows.reduce((t, r) => t + r.outstandingPence, 0)
        };
      }).filter((b) => b.count > 0 || b.key === "due_7")
    },

    // 8 — what needs attention
    attention: {
      overdue: upcoming.filter((r) => r.dueIndicator === "OVERDUE"),
      dueSoon: upcoming.filter((r) => r.dueIndicator === "DUE_SOON"),
      awaitingReview: counts.awaitingReview,
      flaggedDuplicates: counts.flaggedDuplicates,
      informationRequired: counts.informationRequired
    },

    // 9 — the last things that happened
    recent,

    // 10 — year on year
    yearOnYear: await yearOnYear(env, on, startMonth, filters),

    openingPence: openingBalances.outstandingPence,
    closingPence: closingBalances.outstandingPence
  };
}

function card(metric, label, pence, comparedPence, help) {
  const change =
    comparedPence === null || comparedPence === 0
      ? null
      : Math.round(((pence - comparedPence) / Math.abs(comparedPence)) * 1000) / 10;
  return {
    metric, label, help,
    totalPence: pence,
    comparedWith: comparedPence,
    changePercent: change,
    direction: comparedPence === null ? null : pence > comparedPence ? "up" : pence < comparedPence ? "down" : "flat"
  };
}

const previousDay = (date) => {
  const [y, m, d] = String(date).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
};

/** Approved requests with money still to pay, as they stand now. */
async function loadOutstanding(env, { branchId, venueId }) {
  const where = ["r.status IN ('APPROVED','PARTIALLY_PAID')"];
  const binds = [];
  if (branchId) {
    where.push("r.branch_id = ?");
    binds.push(branchId);
  }
  if (venueId) {
    where.push("r.venue_id = ?");
    binds.push(venueId);
  }
  const rows = await all(
    env,
    `SELECT r.id, r.reference, r.due_date, r.status, r.approved_pence, r.paid_pence,
            v.name AS venue_name, b.name AS branch_name
       FROM vp_requests r
       LEFT JOIN vp_venues v   ON v.id = r.venue_id
       LEFT JOIN vp_branches b ON b.id = r.branch_id
      WHERE ${where.join(" AND ")}`,
    ...binds
  );
  return rows.map((r) => ({
    id: r.id,
    reference: r.reference,
    dueDate: r.due_date,
    status: r.status,
    venueName: r.venue_name || "",
    branchName: r.branch_name || "",
    outstandingPence: Number(r.approved_pence || 0) - Number(r.paid_pence || 0)
  }));
}

/** Overdue first, then due soonest — the list finance works from. */
async function loadUpcoming(env, { branchId, venueId, dueSoonDays }) {
  const on = today();
  const horizon = new Date(Date.parse(`${on}T00:00:00Z`) + dueSoonDays * 86400000).toISOString().slice(0, 10);
  const where = [
    "r.status IN ('SUBMITTED','UNDER_REVIEW','INFORMATION_REQUIRED','APPROVED','PARTIALLY_PAID')",
    "r.due_date IS NOT NULL",
    "r.due_date <= ?"
  ];
  const binds = [horizon];
  if (branchId) {
    where.push("r.branch_id = ?");
    binds.push(branchId);
  }
  if (venueId) {
    where.push("r.venue_id = ?");
    binds.push(venueId);
  }
  const rows = await all(
    env,
    `SELECT r.id, r.reference, r.status, r.due_date, r.requested_pence, r.approved_pence, r.paid_pence,
            r.first_name, r.last_name, v.name AS venue_name, b.name AS branch_name
       FROM vp_requests r
       LEFT JOIN vp_venues v   ON v.id = r.venue_id
       LEFT JOIN vp_branches b ON b.id = r.branch_id
      WHERE ${where.join(" AND ")}
      ORDER BY r.due_date
      LIMIT 100`,
    ...binds
  );
  return rows.map((r) => ({
    id: r.id,
    reference: r.reference,
    status: r.status,
    statusLabel: REQUEST_STATUS_LABELS[r.status],
    dueDate: r.due_date,
    venueName: r.venue_name || "",
    branchName: r.branch_name || "",
    requestorName: `${r.first_name} ${r.last_name}`.trim(),
    outstandingPence:
      r.approved_pence === null
        ? Number(r.requested_pence || 0)
        : Number(r.approved_pence) - Number(r.paid_pence || 0),
    dueIndicator: dueIndicator(r.status, r.due_date, dueSoonDays, on)
  }));
}

async function loadRecent(env, { branchId, venueId }) {
  const where = ["l.type IN ('REQUESTED','APPROVED','PAYMENT','REVERSAL','ADJUSTMENT','COMMITMENT_CANCELLED')"];
  const binds = [];
  if (branchId) {
    where.push("l.branch_id = ?");
    binds.push(branchId);
  }
  if (venueId) {
    where.push("l.venue_id = ?");
    binds.push(venueId);
  }
  const rows = await all(
    env,
    `SELECT l.type, l.amount_pence, l.effective_date, l.occurred_at, l.actor_name, l.note,
            r.id AS request_id, r.reference, r.status, v.name AS venue_name
       FROM vp_ledger l
       JOIN vp_requests r ON r.id = l.request_id
       LEFT JOIN vp_venues v ON v.id = l.venue_id
      WHERE ${where.join(" AND ")}
      ORDER BY l.occurred_at DESC
      LIMIT 12`,
    ...binds
  );
  const VERB = {
    REQUESTED: "requested",
    APPROVED: "approved",
    PAYMENT: "paid",
    REVERSAL: "reversed",
    ADJUSTMENT: "adjusted",
    COMMITMENT_CANCELLED: "cancelled"
  };
  return rows.map((r) => ({
    type: r.type,
    verb: VERB[r.type],
    amountPence: Number(r.amount_pence),
    effectiveDate: r.effective_date,
    occurredAt: r.occurred_at,
    actorName: r.actor_name || "",
    note: r.note || "",
    requestId: r.request_id,
    reference: r.reference,
    status: r.status,
    venueName: r.venue_name || ""
  }));
}

async function loadCounts(env, { branchId, venueId, dueSoonDays }) {
  const scope = [];
  const binds = [];
  if (branchId) {
    scope.push("AND branch_id = ?");
    binds.push(branchId);
  }
  if (venueId) {
    scope.push("AND venue_id = ?");
    binds.push(venueId);
  }
  const s = scope.join(" ");
  const row = await first(
    env,
    `SELECT
       (SELECT COUNT(*) FROM vp_requests WHERE status IN ('SUBMITTED','UNDER_REVIEW') ${s}) AS awaiting_review,
       (SELECT COUNT(*) FROM vp_requests WHERE duplicate_state = 'FLAGGED'
          AND status IN ('SUBMITTED','UNDER_REVIEW','INFORMATION_REQUIRED') ${s}) AS flagged,
       (SELECT COUNT(*) FROM vp_requests WHERE status = 'INFORMATION_REQUIRED' ${s}) AS info_required`,
    ...binds, ...binds, ...binds
  );
  return {
    awaitingReview: Number(row.awaiting_review),
    flaggedDuplicates: Number(row.flagged),
    informationRequired: Number(row.info_required)
  };
}

/** This financial year against the two before it. */
async function yearOnYear(env, on, startMonth, filters) {
  const years = [0, -1, -2].map((offset) => financialYear(shiftYear(on, offset), startMonth));
  const loaded = await Promise.all(
    years.map((fy) => loadLedger(env, { from: fy.from, to: fy.to, ...filters }).then(summarise))
  );
  return years.map((fy, i) => ({
    label: fy.label,
    from: fy.from,
    to: fy.to,
    requestedPence: loaded[i].requested,
    approvedPence: loaded[i].approved,
    paidPence: loaded[i].netPaid,
    isCurrent: i === 0
  }));
}
