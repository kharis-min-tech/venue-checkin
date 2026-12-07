"use strict";
/*
 * The finance admin area.
 *
 * One page, six tabs, one slide-over panel that shows a request, a drill-down
 * or a venue. Everything the dashboard renders comes from a single
 * /api/vp/admin/dashboard response, so every figure on the screen is as at the
 * same instant — ten separate fetches could disagree with each other if a
 * payment landed between two of them.
 *
 * The dashboard's filters live in the address bar, so a particular view can be
 * bookmarked or pasted into an email and come back the same.
 */
(function () {
  const {
    esc, escAttr, api, download, money, moneyShort, date, dateShort, dateTime,
    relativeDays, plural, badge, dueLabel, showErrors, clearErrors, alertBox,
    busy, toast, debounce, query, setQuery, enhance, options, optionsFromMap,
    fileSize, ICONS, copy
  } = window.VP;

  const $ = (id) => document.getElementById(id);
  const val = (id) => ($(id) ? $(id).value.trim() : "");

  let me = null;
  let tab = "dashboard";
  let dash = null;
  let queueState = null;
  const loaded = {};        // which tabs have been fetched at least once

  // ───────────────────────────── sign in ─────────────────────────────

  async function boot() {
    let session;
    try {
      session = await api("/api/vp/admin/session");
    } catch {
      session = { signedIn: false };
    }
    if (session.signedIn) {
      me = session;
      showApp();
    } else {
      $("login-view").classList.remove("hide");
    }
  }

  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = $("login-form");
    clearErrors(form);
    alertBox($("login-alert"), "");
    busy($("login-btn"), true, "Signing in…");
    try {
      me = await api("/api/vp/admin/login", {
        method: "POST",
        body: { name: val("login-name"), passcode: val("login-passcode") }
      });
      $("login-view").classList.add("hide");
      $("login-passcode").value = "";
      showApp();
    } catch (err) {
      if (err.fields) showErrors(form, err.fields);
      else alertBox($("login-alert"), err.message);
    } finally {
      busy($("login-btn"), false);
    }
  });

  $("logout-btn").addEventListener("click", async () => {
    try {
      await api("/api/vp/admin/logout", { method: "POST" });
    } catch { /* the cookie is cleared either way */ }
    location.reload();
  });

  function showApp() {
    $("app-view").classList.remove("hide");
    $("who").textContent = me.name;
    // Which team you are signed in as, beside your name: the two teams see
    // different buttons, so it has to be obvious which one you are.
    const badge = $("who-role");
    if (badge) badge.textContent = me.roleLabel || "";

    // Venues and Settings are the venues team's to change; the office has no
    // write on either, so the server refuses the save. Showing the tab anyway
    // meant the office could fill the settings form in and get "Something
    // went wrong" for their trouble — a control that can only ever produce an
    // error. Both teams still see the dashboard, the queue, the ledger and
    // the audit log.
    const WRITE_TAB = { venues: "venues", settings: "settings" };
    for (const [tabName, action] of Object.entries(WRITE_TAB)) {
      if (allowed(action)) continue;
      const button = document.querySelector(`#tabs [data-tab="${tabName}"]`);
      if (button) button.remove();
    }

    const open = [...document.querySelectorAll("#tabs [data-tab]")].map((b) => b.dataset.tab);
    const initial = query().tab;
    tab = open.includes(initial) ? initial : "dashboard";
    switchTo(tab, { fromUrl: true });
  }

  /** When a session expires mid-use, say so once rather than failing silently. */
  function handle(err) {
    if (err.status === 403) {
      alertBox($("app-alert"), "Your session has ended. Please sign in again.");
      setTimeout(() => location.reload(), 1600);
      return;
    }
    alertBox($("app-alert"), err.message);
  }

  // ───────────────────────────── tabs ─────────────────────────────

  $("tabs").addEventListener("click", (e) => {
    const button = e.target.closest(".tab");
    if (button) switchTo(button.dataset.tab);
  });

  $("refresh-btn").addEventListener("click", () => {
    delete loaded[tab];
    switchTo(tab);
  });

  function switchTo(next, opts) {
    tab = next;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === next));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hide"));
    $(`panel-${next}`).classList.remove("hide");
    alertBox($("app-alert"), "");

    const params = { ...query(), tab: next };
    if (!(opts && opts.fromUrl)) setQuery(params);

    const render = {
      dashboard: renderDashboard,
      queue: renderQueue,
      payments: renderPayments,
      venues: renderVenues,
      settings: renderSettings,
      audit: renderAudit
    }[next];
    if (!loaded[next] || (opts && opts.force)) render();
  }

  const spinner = (el, text) => {
    el.innerHTML = `<div class="spin">${esc(text || "Loading…")}</div>`;
  };

  // ───────────────────────────── the slide-over ─────────────────────────────

  let lastFocused = null;

  function openPanel(title, sub) {
    lastFocused = document.activeElement;
    $("panel-title").textContent = title;
    $("panel-sub").textContent = sub || "";
    $("panel").hidden = false;
    // A frame's delay so the transform transition actually runs.
    requestAnimationFrame(() => {
      $("panel").classList.add("show");
      $("scrim").classList.add("show");
    });
    document.body.style.overflow = "hidden";
    $("panel-close").focus();
  }

  function closePanel() {
    $("panel").classList.remove("show");
    $("scrim").classList.remove("show");
    document.body.style.overflow = "";
    setTimeout(() => {
      $("panel").hidden = true;
      $("panel-body").innerHTML = "";
    }, 220);
    if (lastFocused && lastFocused.focus) lastFocused.focus();
  }

  $("panel-close").addEventListener("click", closePanel);
  $("scrim").addEventListener("click", closePanel);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("panel").hidden) closePanel();
  });

  // ───────────────────────────── the dashboard ─────────────────────────────

  function dashQuery() {
    const q = query();
    return {
      period: q.period || "ytd",
      from: q.from || "",
      to: q.to || "",
      month: q.month || "",
      branchId: q.branchId || "",
      venueId: q.venueId || "",
      dateField: q.dateField || "effective"
    };
  }

  async function renderDashboard() {
    const panel = $("panel-dashboard");
    spinner(panel, "Building the dashboard…");
    try {
      const params = new URLSearchParams(dashQuery());
      dash = await api(`/api/vp/admin/dashboard?${params}`);
    } catch (err) {
      panel.innerHTML = "";
      handle(err);
      return;
    }
    loaded.dashboard = true;
    drawDashboard(dash);
  }

  function drawDashboard(d) {
    const panel = $("panel-dashboard");
    const f = d.filters;

    panel.innerHTML = `
      <div class="vp-filters">
        <div>
          <label for="f-period">Period</label>
          <select id="f-period">${optionsFromMap(
            Object.fromEntries(d.options.periods.map((p) => [p.key, p.label])), d.period.key
          )}</select>
        </div>
        <div id="custom-from" class="${d.period.key === "custom" ? "" : "hide"}">
          <label for="f-from">From</label>
          <input type="date" id="f-from" value="${escAttr(d.period.from)}" />
        </div>
        <div id="custom-to" class="${d.period.key === "custom" ? "" : "hide"}">
          <label for="f-to">To</label>
          <input type="date" id="f-to" value="${escAttr(d.period.to)}" />
        </div>
        <div>
          <label for="f-branch">Branch</label>
          <select id="f-branch">${options(d.options.branches, f.branchId, { placeholder: "All branches" })}</select>
        </div>
        <div>
          <label for="f-venue">Venue</label>
          <select id="f-venue">${options(d.options.venues, f.venueId, { placeholder: "All venues" })}</select>
        </div>
        <div>
          <label for="f-datefield">Count figures by</label>
          <select id="f-datefield">${optionsFromMap(
            Object.fromEntries(d.options.dateFields.map((x) => [x.key, x.label])), f.dateField
          )}</select>
        </div>
      </div>

      <p class="muted" style="margin:-6px 0 16px;font-size:.86rem;">
        ${esc(d.period.label)} — ${date(d.period.from)} to ${date(d.period.to)},
        counted by ${esc(d.period.dateFieldLabel.toLowerCase())}.
        Compared with ${date(d.comparison.from)} to ${date(d.comparison.to)}.
      </p>

      ${attentionBar(d)}

      <div class="vp-cards" id="cards"></div>

      <section class="vp-section card">
        <div class="vp-section-head">
          <div>
            <h2>Month by month</h2>
            <p>Click a column to see what it's made of.</p>
          </div>
        </div>
        <div id="chart-trends"></div>
      </section>

      <section class="vp-section card">
        <div class="vp-section-head">
          <div>
            <h2>The last 12 months</h2>
            <p>${d.breakdown.showBalances
              ? "Each month's closing balance is the next month's opening balance, rebuilt from the ledger."
              : "Balances aren't shown on this view: a running balance only means something on the date a change took effect."}</p>
          </div>
          <button type="button" class="btn btn--ghost btn--sm" id="export-breakdown">Export CSV</button>
        </div>
        <div class="table-scroll" id="breakdown"></div>
      </section>

      <div class="vp-grid-2">
        <section class="vp-section card">
          <div class="vp-section-head">
            <div><h2>By branch</h2><p>Every branch, so this one can be compared.</p></div>
            <button type="button" class="btn btn--ghost btn--sm" id="export-branches">CSV</button>
          </div>
          <div id="chart-branches"></div>
        </section>
        <section class="vp-section card">
          <div class="vp-section-head">
            <div><h2>By venue</h2><p>Top ten, with merged venues rolled up.</p></div>
            <button type="button" class="btn btn--ghost btn--sm" id="export-venues">CSV</button>
          </div>
          <div id="chart-venues"></div>
        </section>
      </div>

      <div class="vp-grid-2">
        <section class="vp-section card">
          <div class="vp-section-head">
            <div><h2>Still to pay</h2><p>${money(d.outstanding.totalPence)} approved and not yet paid.</p></div>
          </div>
          <div id="chart-outstanding"></div>
        </section>
        <section class="vp-section card">
          <div class="vp-section-head">
            <div><h2>Year on year</h2><p>This financial year against the two before it.</p></div>
          </div>
          <div id="chart-yoy"></div>
        </section>
      </div>

      <section class="vp-section card">
        <div class="vp-section-head">
          <div><h2>Year to date</h2><p>${esc(d.yearToDate.label)}</p></div>
        </div>
        <div class="vp-money-grid">
          <div class="vp-money-cell"><div class="k">Requested</div><div class="v">${money(d.yearToDate.requestedPence)}</div></div>
          <div class="vp-money-cell"><div class="k">Approved</div><div class="v">${money(d.yearToDate.approvedPence)}</div></div>
          <div class="vp-money-cell vp-money-cell--paid"><div class="k">Paid</div><div class="v">${money(d.yearToDate.paidPence)}</div></div>
          <div class="vp-money-cell"><div class="k">Cancelled</div><div class="v">${money(d.yearToDate.cancelledPence)}</div></div>
          <div class="vp-money-cell"><div class="k">Corrections</div><div class="v">${money(d.yearToDate.adjustmentsPence)}</div></div>
        </div>
        <p class="hint" style="margin:10px 0 0;">
          ${esc(d.yearToDate.fullYear.label)}: ${money(d.yearToDate.fullYear.requestedPence)} requested,
          ${money(d.yearToDate.fullYear.approvedPence)} approved,
          ${money(d.yearToDate.fullYear.paidPence)} paid.
        </p>
      </section>

      <div class="vp-grid-2">
        <section class="vp-section card">
          <div class="vp-section-head"><div><h2>Needs paying</h2><p>Overdue first.</p></div></div>
          <div id="upcoming"></div>
        </section>
        <section class="vp-section card">
          <div class="vp-section-head"><div><h2>Just happened</h2><p>The last twelve movements.</p></div></div>
          <div id="recent"></div>
        </section>
      </div>`;

    enhance(panel);
    drawCards(d);
    drawCharts(d);
    drawBreakdown(d);
    drawLists(d);
    wireDashFilters(d);
  }

  function attentionBar(d) {
    const bits = [];
    if (d.attention.overdue.length) {
      bits.push(`<button type="button" class="vp-chip on" data-go="overdue">
        <span class="n">${d.attention.overdue.length}</span> overdue</button>`);
    }
    if (d.attention.dueSoon.length) {
      bits.push(`<button type="button" class="vp-chip" data-go="duesoon">
        <span class="n">${d.attention.dueSoon.length}</span> due soon</button>`);
    }
    if (d.attention.awaitingReview) {
      bits.push(`<button type="button" class="vp-chip" data-go="review">
        <span class="n">${d.attention.awaitingReview}</span> to review</button>`);
    }
    if (d.attention.informationRequired) {
      bits.push(`<button type="button" class="vp-chip" data-go="info">
        <span class="n">${d.attention.informationRequired}</span> waiting on the requestor</button>`);
    }
    if (d.attention.flaggedDuplicates) {
      bits.push(`<button type="button" class="vp-chip" data-go="flagged">
        <span class="n">${d.attention.flaggedDuplicates}</span> flagged as possible duplicates</button>`);
    }
    if (!bits.length) return "";
    return `<div class="vp-chips" id="attention">${bits.join("")}</div>`;
  }

  function drawCards(d) {
    $("cards").innerHTML = d.summary.map((c) => {
      const change = c.changePercent === null || c.changePercent === undefined
        ? (c.asAt ? `<span class="vp-card-change flat">as at ${dateShort(c.asAt)}</span>` : "")
        : `<span class="vp-card-change ${c.direction}">
             ${c.direction === "up" ? ICONS.up : c.direction === "down" ? ICONS.down : ""}
             ${Math.abs(c.changePercent)}%
             <span class="vp-vs">vs ${money(c.comparedWith, { whole: true })} last year</span>
           </span>`;
      return `
        <button type="button" class="vp-card" data-metric="${escAttr(c.metric)}">
          <span class="vp-card-label">${esc(c.label)}</span>
          <span class="vp-card-value">${money(c.totalPence)}</span>
          ${change}
          <span class="vp-card-help">${esc(c.help)}</span>
        </button>`;
    }).join("");

    $("cards").querySelectorAll("[data-metric]").forEach((card) => {
      card.addEventListener("click", () => drill(card.dataset.metric));
    });
  }

  function drawCharts(d) {
    window.VPCharts.columns($("chart-trends"), {
      rows: d.trends.months,
      series: d.trends.series.map((s) => ({ key: s.key, label: s.label, colour: s.colour })),
      rowHeading: "Month",
      ariaLabel: "Requested, approved and paid by month",
      onPick: (row, series) => {
        const metric = series.key === "requestedPence" ? "requested"
                     : series.key === "approvedPence" ? "approved" : "netpaid";
        const month = d.breakdown.months.find((m) => m.key === row.key);
        drill(metric, month ? month.range : null, `${series.label}, ${row.label}`);
      }
    });

    window.VPCharts.bars($("chart-branches"), {
      rows: d.byBranch.map((b) => ({ label: b.name, value: b.paidPence, requested: b.requestedPence, approved: b.approvedPence })),
      series: [
        { key: "value", label: "Paid", colour: "paid" },
        { key: "approved", label: "Approved", colour: "approved" },
        { key: "requested", label: "Requested", colour: "requested" }
      ],
      rowHeading: "Branch",
      ariaLabel: "Amount paid by branch",
      onPick: (row) => {
        const branch = d.byBranch.find((b) => b.name === row.label);
        if (!branch || !branch.id) return;
        setQuery({ ...query(), branchId: branch.id });
        renderDashboard();
      }
    });

    window.VPCharts.bars($("chart-venues"), {
      rows: d.byVenue.map((v) => ({ label: v.name, value: v.paidPence, requested: v.requestedPence, approved: v.approvedPence })),
      series: [
        { key: "value", label: "Paid", colour: "paid" },
        { key: "approved", label: "Approved", colour: "approved" },
        { key: "requested", label: "Requested", colour: "requested" }
      ],
      rowHeading: "Venue",
      ariaLabel: "Amount paid by venue"
    });

    // Colour carries the urgency here: overdue buckets are the critical red,
    // "due within 7 days" the amber, everything later the calm purple.
    window.VPCharts.bars($("chart-outstanding"), {
      rows: d.outstanding.buckets.map((b) => ({
        label: b.label,
        value: b.totalPence,
        count: b.count,
        colour: b.key.startsWith("overdue") ? "critical"
              : b.key === "due_7" ? "scheduled" : "approved"
      })),
      series: [{ key: "value", label: "Still to pay", colour: "approved" }],
      rowHeading: "When it's due",
      ariaLabel: "Money still to pay, by how close the due date is",
      onPick: (row) => {
        const bucket = d.outstanding.buckets.find((b) => b.label === row.label);
        if (bucket && bucket.key.startsWith("overdue")) drill("overdue");
        else drill("outstanding");
      }
    });

    window.VPCharts.bars($("chart-yoy"), {
      rows: d.yearOnYear.map((y) => ({
        label: y.label + (y.isCurrent ? " (so far)" : ""),
        value: y.paidPence, approved: y.approvedPence, requested: y.requestedPence,
        colour: y.isCurrent ? "paid" : "context"
      })),
      series: [
        { key: "value", label: "Paid", colour: "paid" },
        { key: "approved", label: "Approved", colour: "approved" },
        { key: "requested", label: "Requested", colour: "requested" }
      ],
      rowHeading: "Financial year",
      ariaLabel: "Paid by financial year"
    });
  }

  function drawBreakdown(d) {
    const showBalances = d.breakdown.showBalances;
    const cell = (value, metric, range) => {
      const zero = !value;
      return `<td class="num">
        <button type="button" class="vp-drill" data-zero="${zero ? 1 : 0}"
                ${zero ? "" : `data-metric="${escAttr(metric)}" data-from="${escAttr(range.from)}" data-to="${escAttr(range.to)}"`}>
          ${money(value)}
        </button>
      </td>`;
    };

    $("breakdown").innerHTML = `
      <table class="vp-table">
        <thead>
          <tr>
            <th>Month</th>
            ${showBalances ? "<th class='num'>Opening</th>" : ""}
            <th class="num">Requested</th>
            <th class="num">Approved</th>
            <th class="num">Cancelled</th>
            <th class="num">Paid</th>
            <th class="num">Corrections</th>
            ${showBalances ? "<th class='num'>Closing</th>" : ""}
          </tr>
        </thead>
        <tbody>
          ${d.breakdown.months.map((m) => `
            <tr>
              <td class="vp-row-head">${esc(m.label)}</td>
              ${showBalances ? `<td class="num">${money(m.openingPence)}</td>` : ""}
              ${cell(m.requested, "requested", m.range)}
              ${cell(m.approved, "approved", m.range)}
              ${cell(m.cancelled, "cancelled", m.range)}
              ${cell(m.netPaid, "netpaid", m.range)}
              ${cell(m.reversal + m.adjustment, "adjustments", m.range)}
              ${showBalances ? `<td class="num">${money(m.closingPence)}</td>` : ""}
            </tr>`).join("")}
        </tbody>
        <tfoot>
          <tr>
            <td>12-month total</td>
            ${showBalances ? `<td class="num">${money(d.breakdown.openingPence)}</td>` : ""}
            <td class="num">${money(d.breakdown.totals.requested)}</td>
            <td class="num">${money(d.breakdown.totals.approved)}</td>
            <td class="num">${money(d.breakdown.totals.cancelled)}</td>
            <td class="num">${money(d.breakdown.totals.netPaid)}</td>
            <td class="num">${money(d.breakdown.totals.reversal + d.breakdown.totals.adjustment)}</td>
            ${showBalances ? `<td class="num">${money(d.breakdown.closingPence)}</td>` : ""}
          </tr>
        </tfoot>
      </table>`;

    $("breakdown").querySelectorAll(".vp-drill[data-metric]").forEach((button) => {
      button.addEventListener("click", () => {
        drill(button.dataset.metric, { from: button.dataset.from, to: button.dataset.to });
      });
    });
  }

  function drawLists(d) {
    const upcoming = [...d.attention.overdue, ...d.attention.dueSoon];
    $("upcoming").innerHTML = upcoming.length
      ? upcoming.map((r) => `
          <button type="button" class="vp-row" data-request="${escAttr(r.id)}">
            <div class="vp-row-main">
              <div class="vp-row-title"><span class="vp-ref">${esc(r.reference)}</span>${badge(r.status, r.statusLabel)}</div>
              <div class="vp-row-meta">${esc(r.venueName)} · ${esc(r.branchName)} · ${esc(r.requestorName)}</div>
              <div class="vp-row-meta">${dueLabel(r.dueIndicator, r.dueDate)}</div>
            </div>
            <div class="vp-row-money"><span class="vp-amount">${money(r.outstandingPence)}</span></div>
          </button>`).join("")
      : `<p class="empty">Nothing is overdue or due soon.</p>`;

    $("recent").innerHTML = d.recent.length
      ? d.recent.map((e) => `
          <button type="button" class="vp-row" data-request="${escAttr(e.requestId)}">
            <div class="vp-row-main">
              <div class="vp-row-title"><span class="vp-ref">${esc(e.reference)}</span>
                <span class="muted" style="font-weight:500;">${esc(e.verb)}</span></div>
              <div class="vp-row-meta">${esc(e.venueName)}${e.actorName ? ` · by ${esc(e.actorName)}` : ""} · ${dateShort(e.effectiveDate)}</div>
            </div>
            <div class="vp-row-money"><span class="vp-amount">${money(e.amountPence)}</span></div>
          </button>`).join("")
      : `<p class="empty">Nothing yet.</p>`;

    document.querySelectorAll("[data-request]").forEach((row) => {
      row.addEventListener("click", () => openRequest(row.dataset.request));
    });

    const jump = {
      overdue: { tab: "queue", due: "OVERDUE" },
      duesoon: { tab: "queue", due: "DUE_SOON" },
      review: { tab: "queue", status: "SUBMITTED,UNDER_REVIEW" },
      info: { tab: "queue", status: "INFORMATION_REQUIRED" },
      flagged: { tab: "queue", flagged: "1" }
    };
    (document.querySelectorAll("#attention [data-go]") || []).forEach((chip) => {
      chip.addEventListener("click", () => {
        const target = jump[chip.dataset.go];
        setQuery({ ...target });
        delete loaded.queue;
        switchTo("queue", { fromUrl: true });
      });
    });
  }

  function wireDashFilters(d) {
    const apply = () => {
      const next = {
        tab: "dashboard",
        period: val("f-period"),
        branchId: val("f-branch"),
        venueId: val("f-venue"),
        dateField: val("f-datefield")
      };
      if (next.period === "custom") {
        next.from = val("f-from");
        next.to = val("f-to");
      }
      setQuery(next);
      renderDashboard();
    };

    $("f-period").addEventListener("change", () => {
      const custom = val("f-period") === "custom";
      $("custom-from").classList.toggle("hide", !custom);
      $("custom-to").classList.toggle("hide", !custom);
      if (!custom) apply();
    });
    ["f-branch", "f-venue", "f-datefield"].forEach((id) => $(id).addEventListener("change", apply));
    ["f-from", "f-to"].forEach((id) => $(id).addEventListener("change", () => {
      if (val("f-from") && val("f-to")) apply();
    }));

    const exportUrl = (what) => {
      const params = new URLSearchParams({ ...dashQuery(), what });
      return `/api/vp/admin/reports/export?${params}`;
    };
    $("export-breakdown").addEventListener("click", () => download(exportUrl("breakdown")));
    $("export-branches").addEventListener("click", () => download(exportUrl("branches")));
    $("export-venues").addEventListener("click", () => download(exportUrl("venues")));
  }

  // ───────────────────────────── drill-down ─────────────────────────────

  async function drill(metric, range, title) {
    const params = new URLSearchParams({ ...dashQuery(), metric });
    if (range && range.from) {
      params.set("from", range.from);
      params.set("to", range.to);
    }
    openPanel(title || "Loading…", "");
    spinner($("panel-body"));

    let result;
    try {
      result = await api(`/api/vp/admin/reports/drill?${params}`);
    } catch (err) {
      $("panel-body").innerHTML = `<div class="alert alert--error">${esc(err.message)}</div>`;
      return;
    }

    $("panel-title").textContent = result.label;
    $("panel-sub").textContent = result.asAt
      ? `As at ${date(result.asAt)} — ${money(result.totalPence)} across ${plural(result.count, "request")}`
      : `${date(result.period.from)} to ${date(result.period.to)} — ${money(result.totalPence)} across ${plural(result.count, "line")}`;

    const isLedger = result.rows.some((r) => r.kind === "ledger");
    $("panel-body").innerHTML = `
      <div class="vp-bar">
        <div class="vp-money-cell" style="flex:1;">
          <div class="k">Total</div><div class="v">${money(result.totalPence)}</div>
        </div>
        <button type="button" class="btn btn--ghost btn--sm" id="drill-csv">Export CSV</button>
      </div>
      ${result.truncated ? `<div class="alert alert--info">Only the first ${result.rows.length} lines are shown. Export the CSV for all of them.</div>` : ""}
      ${result.rows.length ? `<div class="table-scroll">
        <table class="vp-table">
          <thead><tr>
            <th>${isLedger ? "Date" : "Due"}</th><th>Reference</th><th>${isLedger ? "What" : "Status"}</th>
            <th>Venue</th><th class="num">Amount</th>
          </tr></thead>
          <tbody>${result.rows.map((r) => `
            <tr>
              <td>${dateShort(r.date)}</td>
              <td><button type="button" class="vp-drill" data-request="${escAttr(r.requestId)}">
                <span class="vp-ref">${esc(r.reference)}</span></button></td>
              <td>${isLedger ? esc(r.type.replace(/_/g, " ").toLowerCase()) : badge(r.status, r.statusLabel)}</td>
              <td>${esc(r.venueName)}</td>
              <td class="num">${money(r.amountPence)}</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>` : `<p class="empty">Nothing in this period.</p>`}`;

    $("drill-csv").addEventListener("click", () => {
      params.set("format", "csv");
      download(`/api/vp/admin/reports/drill?${params}`);
    });
    $("panel-body").querySelectorAll("[data-request]").forEach((button) => {
      button.addEventListener("click", () => openRequest(button.dataset.request));
    });
  }

  // ───────────────────────────── the queue ─────────────────────────────

  /**
   * Which team is holding it. Shown only while it is somebody's to act on —
   * on a paid, rejected or cancelled request the status already says all
   * there is to say, and a second chip beside it would be noise.
   */
  function stageChip(r) {
    if (!r || r.stage === "DONE") return "";
    if (r.stage === "OFFICE") return `<span class="vp-stage vp-stage--office">With the church office</span>`;
    if (r.status === "APPROVED") return `<span class="vp-stage vp-stage--wait">Waiting to go to the office</span>`;
    return `<span class="vp-stage">With the venues team</span>`;
  }

  function queueFilters() {
    const q = query();
    return {
      status: q.status || "",
      branchId: q.branchId || "",
      q: q.q || "",
      from: q.from || "",
      to: q.to || "",
      dateField: q.dateField && q.dateField !== "effective" ? q.dateField : "submitted",
      sort: q.sort || "submitted_desc",
      due: q.due || "",
      flagged: q.flagged || "",
      stage: q.stage || "",
      limit: q.limit || "50",
      offset: q.offset || "0"
    };
  }

  async function renderQueue() {
    const panel = $("panel-queue");
    spinner(panel, "Loading the requests…");
    try {
      queueState = await api(`/api/vp/admin/requests?${new URLSearchParams(queueFilters())}`);
    } catch (err) {
      panel.innerHTML = "";
      handle(err);
      return;
    }
    loaded.queue = true;
    drawQueue(queueState);
  }

  function drawQueue(s) {
    const f = queueFilters();
    const panel = $("panel-queue");
    $("count-queue").textContent = s.total ? `(${s.total})` : "";

    panel.innerHTML = `
      <div class="vp-filters">
        <div style="grid-column:span 2;">
          <label for="q-search">Search</label>
          <input id="q-search" value="${escAttr(f.q)}" placeholder="Reference, name, venue, invoice number" />
        </div>
        <div>
          <label for="q-status">Status</label>
          <select id="q-status">${optionsFromMap(s.options.statuses, f.status, "Any status")}</select>
        </div>
        <div>
          <label for="q-branch">Branch</label>
          <select id="q-branch">${options(s.options.branches, f.branchId, { placeholder: "All branches" })}</select>
        </div>
        <div>
          <label for="q-sort">Order</label>
          <select id="q-sort">${optionsFromMap({
            submitted_desc: "Newest first", submitted_asc: "Oldest first",
            due_asc: "Due soonest", due_desc: "Due latest",
            amount_desc: "Largest first", amount_asc: "Smallest first",
            reference_asc: "By reference"
          }, f.sort)}</select>
        </div>
        <div class="vp-filter-acts">
          <button type="button" class="btn btn--ghost btn--sm" id="q-csv">CSV</button>
          <button type="button" class="btn btn--ghost btn--sm" id="q-clear">Clear</button>
        </div>
      </div>

      <div class="vp-chips">
        <button type="button" class="vp-chip ${f.due === "OVERDUE" ? "on" : ""}" data-f="due:OVERDUE">Overdue</button>
        <button type="button" class="vp-chip ${f.due === "DUE_SOON" ? "on" : ""}" data-f="due:DUE_SOON">Due soon</button>
        <button type="button" class="vp-chip ${f.flagged === "1" ? "on" : ""}" data-f="flagged:1">Possible duplicates</button>
        <button type="button" class="vp-chip ${f.status === "SUBMITTED,UNDER_REVIEW" ? "on" : ""}" data-f="status:SUBMITTED,UNDER_REVIEW">To review</button>
        <button type="button" class="vp-chip ${f.status === "APPROVED,PARTIALLY_PAID" ? "on" : ""}" data-f="status:APPROVED,PARTIALLY_PAID">To pay</button>
        ${/* Each team's own queue. "Waiting to go over" is the one that
              otherwise goes unwatched: approved by the venues team and never
              passed on, so the requestor is waiting and nobody is acting. */ ""}
        <button type="button" class="vp-chip ${f.stage === "OFFICE" ? "on" : ""}" data-f="stage:OFFICE">With the church office</button>
        <button type="button" class="vp-chip ${f.stage === "AWAITING_HANDOVER" ? "on" : ""}" data-f="stage:AWAITING_HANDOVER">Waiting to go to the office</button>
      </div>

      <div class="vp-money-grid">
        <div class="vp-money-cell"><div class="k">Requested</div><div class="v">${money(s.totals.requestedPence)}</div></div>
        <div class="vp-money-cell"><div class="k">Approved</div><div class="v">${money(s.totals.approvedPence)}</div></div>
        <div class="vp-money-cell vp-money-cell--paid"><div class="k">Paid</div><div class="v">${money(s.totals.paidPence)}</div></div>
        <div class="vp-money-cell vp-money-cell--owing"><div class="k">Still to pay</div><div class="v">${money(s.totals.outstandingPence)}</div></div>
      </div>

      <section class="card mt">
        ${s.requests.length ? s.requests.map(queueRow).join("") : `<p class="empty">No requests match these filters.</p>`}
      </section>

      ${s.total > s.requests.length ? `
        <div class="center mt">
          <button type="button" class="btn btn--ghost btn--sm" id="q-more">
            Show more — ${s.requests.length} of ${s.total}
          </button>
        </div>` : ""}`;

    enhance(panel);

    panel.querySelectorAll("[data-request]").forEach((row) => {
      row.addEventListener("click", () => openRequest(row.dataset.request));
    });

    const apply = (changes) => {
      setQuery({ tab: "queue", ...queueFilters(), offset: "0", ...changes });
      renderQueue();
    };
    $("q-search").addEventListener("input", debounce(() => apply({ q: val("q-search") }), 320));
    $("q-status").addEventListener("change", () => apply({ status: val("q-status") }));
    $("q-branch").addEventListener("change", () => apply({ branchId: val("q-branch") }));
    $("q-sort").addEventListener("change", () => apply({ sort: val("q-sort") }));
    $("q-clear").addEventListener("click", () => {
      setQuery({ tab: "queue" });
      renderQueue();
    });
    $("q-csv").addEventListener("click", () => {
      download(`/api/vp/admin/requests?${new URLSearchParams({ ...queueFilters(), format: "csv" })}`);
    });
    panel.querySelectorAll("[data-f]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const [key, value] = chip.dataset.f.split(/:(.*)/);
        const current = queueFilters();
        // A second click on a chip clears it, which is what people expect of
        // something that looks switched on.
        apply({ [key]: current[key] === value ? "" : value });
      });
    });
    if ($("q-more")) {
      $("q-more").addEventListener("click", () => {
        setQuery({ tab: "queue", ...queueFilters(), limit: String(Number(queueFilters().limit) + 50) });
        renderQueue();
      });
    }
  }

  function queueRow(r) {
    return `
      <button type="button" class="vp-row" data-request="${escAttr(r.id)}">
        <div class="vp-row-main">
          <div class="vp-row-title">
            <span class="vp-ref">${esc(r.reference)}</span>
            ${badge(r.status, r.statusLabel)}
            ${stageChip(r)}
            ${r.duplicateState === "FLAGGED" ? `<span class="vp-flag">${ICONS.flag} possible duplicate</span>` : ""}
          </div>
          <div class="vp-row-meta">
            ${esc(r.venueName || "No venue")} · ${esc(r.eventName || "—")}
          </div>
          <div class="vp-row-meta">
            ${esc(r.requestor.name)} · ${esc(r.branchName)}${r.departmentName ? ` · ${esc(r.departmentName)}` : ""}
            ${r.invoiceNumber ? ` · invoice ${esc(r.invoiceNumber)}` : ""}
          </div>
          <div class="vp-row-meta">${dueLabel(r.dueIndicator, r.dueDate)}</div>
        </div>
        <div class="vp-row-money">
          <div class="vp-amount">${money(r.approvedPence === null ? r.requestedPence : r.approvedPence)}</div>
          ${r.approvedPence === null
            ? `<div class="vp-of">requested</div>`
            : `<div class="vp-of">approved${r.paidPence ? ` · ${money(r.paidPence)} paid` : ""}</div>`}
        </div>
      </button>`;
  }

  // ───────────────────────────── one request ─────────────────────────────

  let current = null;

  async function openRequest(id) {
    if (!id) return;
    openPanel("Loading…", "");
    spinner($("panel-body"));
    try {
      current = await api(`/api/vp/admin/requests/${id}`);
    } catch (err) {
      $("panel-body").innerHTML = `<div class="alert alert--error">${esc(err.message)}</div>`;
      return;
    }
    drawRequest();
  }

  async function reload() {
    current = await api(`/api/vp/admin/requests/${current.request.id}`);
    drawRequest();
    // The list and the dashboard behind the panel are now out of date. Redraw
    // whichever one is on screen, rather than leaving the row that was just
    // paid still showing its old amount behind the panel, and mark the rest
    // for redrawing when they are next looked at.
    delete loaded.queue;
    delete loaded.dashboard;
    delete loaded.payments;
    if (tab === "queue") await renderQueue();
    else if (tab === "dashboard") await renderDashboard();
    else if (tab === "payments") await renderPayments();
  }

  function drawRequest() {
    const r = current.request;
    $("panel-title").textContent = r.reference || "Draft";
    $("panel-sub").textContent = `${r.venueName || "No venue"} · ${r.requestor.name}`;

    $("panel-body").innerHTML = `
      <div class="vp-bar">
        <div>${badge(r.status, r.statusLabel)} ${stageChip(r)} ${
          r.duplicateState === "FLAGGED" ? `<span class="vp-flag">${ICONS.flag} possible duplicate</span>` : ""
        }</div>
        <div>${dueLabel(r.dueIndicator, r.dueDate)}</div>
      </div>

      ${current.duplicateFindings && current.duplicateFindings.length ? `
        <div class="notice notice--warn">
          <span class="notice-ic" aria-hidden="true">⚠️</span>
          <div>
            <strong>The duplicate check flagged this.</strong>
            <ul style="margin:6px 0 0;padding-left:18px;">
              ${current.duplicateFindings.map((f) => `<li>${esc(f.message || f)}</li>`).join("")}
            </ul>
          </div>
        </div>` : ""}

      ${current.selfApproval ? `
        <div class="notice notice--warn">
          <span class="notice-ic" aria-hidden="true">🚫</span>
          <div>
            <strong>You can't approve this one.</strong>
            It was submitted under your name. Ask a colleague to review it, or change the
            self-approval setting if your team really does work that way.
          </div>
        </div>` : ""}

      <div class="vp-money-grid">
        <div class="vp-money-cell"><div class="k">Invoice</div><div class="v">${money(r.invoiceTotalPence)}</div></div>
        <div class="vp-money-cell"><div class="k">Requested</div><div class="v">${money(r.requestedPence)}</div></div>
        <div class="vp-money-cell"><div class="k">Approved</div><div class="v">${money(r.approvedPence)}</div></div>
        <div class="vp-money-cell vp-money-cell--paid"><div class="k">Paid</div><div class="v">${money(r.paidPence)}</div></div>
        ${r.outstandingPence ? `<div class="vp-money-cell vp-money-cell--owing">
          <div class="k">Still to pay</div><div class="v">${money(r.outstandingPence)}</div></div>` : ""}
      </div>

      <div id="action-area"></div>

      <h2 class="mt">The request</h2>
      <dl class="vp-dl">
        ${[
          ["Requestor", `${r.requestor.name}<br><span class="muted">${esc(r.requestor.email)}${
            r.requestor.phone ? ` · ${esc(r.requestor.phone)}` : ""}</span>`],
          ["Branch", esc(r.branchName)],
          ["Department", esc(r.departmentName)],
          ["Venue", esc(r.venueName) + (r.venueMerged ? ` <span class="muted">(merged)</span>` : "") +
            (r.venuePostcode ? `<br><span class="muted">${esc(r.venueTown)} ${esc(r.venuePostcode)}</span>` : "")],
          ["Event", esc(r.eventName)],
          ["What for", esc(r.purposeLabel)],
          ["Booked", r.bookingStartDate
            ? (r.bookingEndDate && r.bookingEndDate !== r.bookingStartDate
                ? `${date(r.bookingStartDate)} – ${date(r.bookingEndDate)}`
                : date(r.bookingStartDate))
            : ""],
          ["How often", esc(r.frequencyLabel)],
          ["Invoice", `${esc(r.invoiceNumber)}${r.invoiceDate ? `<br><span class="muted">dated ${date(r.invoiceDate)}</span>` : ""}`],
          ["Due", r.dueDate ? `${date(r.dueDate)} <span class="muted">(${relativeDays(r.dueDate)})</span>` : ""],
          ["Kind of payment", esc(r.paymentTypeLabel)],
          ["Sent", r.submittedAt ? dateTime(r.submittedAt) : "Not sent"],
          ["Approved", r.approvedAt ? `${dateTime(r.approvedAt)}<br><span class="muted">by ${esc(r.approvedBy)}</span>` : ""],
          ["How to pay", esc(r.paymentInstructions)],
          ["Booking notes", esc(r.additionalInfo)],
          ["Their comments", esc(r.additionalComments)],
          ["Why rejected", esc(r.rejectionReason)],
          ["Why cancelled", esc(r.cancellationReason)]
        ].filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}
      </dl>

      <h2 class="mt">Documents</h2>
      <ul class="vp-docs">${
        current.documents.length
          ? current.documents.map(adminDocRow).join("")
          : `<li class="empty">Nothing attached.</li>`
      }</ul>

      <h2 class="mt">History</h2>
      <ul class="vp-timeline">${
        current.timeline.map((e) => `
          <li class="vp-tl-item" data-kind="${
            e.type === "PAYMENT" ? "payment"
            : (e.toStatus === "REJECTED" || e.toStatus === "CANCELLED") ? "refused"
            : e.type === "COMMENT" ? "note" : "step"
          }">
            <div class="vp-tl-when">${dateTime(e.at)}${e.actorName ? ` · ${esc(e.actorName)}` : ""}</div>
            <div class="vp-tl-what">${esc(e.summary)}</div>
            ${e.body ? `<div class="vp-tl-body${e.visibility === "INTERNAL" ? " vp-tl-body--internal" : ""}">${
              esc(e.body)}${e.visibility === "INTERNAL" ? `<br><span class="muted">Internal — the requestor can't see this.</span>` : ""
            }</div>` : ""}
          </li>`).join("")
      }</ul>

      <h2 class="mt">Add a note</h2>
      <form id="note-form" novalidate>
        <div class="field" data-field="body">
          <textarea id="note-body" rows="3" placeholder="What you want on the record."></textarea>
          <div class="field-error"></div>
        </div>
        <label class="switch-row" for="note-internal">
          <input type="checkbox" id="note-internal" />
          Internal only — don't send this to the requestor
        </label>
        <button type="submit" class="btn btn--ghost btn--sm" id="note-btn">Add the note</button>
      </form>

      <div class="vp-link-box mt">
        <code id="req-link">${escAttr(location.origin)}/venue-payments/track/…</code>
        <button type="button" class="btn btn--ghost btn--sm" id="req-copy">Copy their link</button>
      </div>`;

    drawActions();
    enhance($("panel-body"));

    $("note-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      busy($("note-btn"), true, "Adding…");
      try {
        await api(`/api/vp/admin/requests/${r.id}/comment`, {
          method: "POST", body: { body: val("note-body"), internal: $("note-internal").checked }
        });
        await reload();
        toast("Note added.");
      } catch (err) {
        if (err.fields) showErrors($("note-form"), err.fields);
        else toast(err.message, true);
      } finally {
        busy($("note-btn"), false);
      }
    });

    // The requestor's link isn't in the admin payload — it's theirs, not ours.
    // Finance can still send them back to it by email from the request page.
    $("req-copy").addEventListener("click", () => {
      toast("The requestor's link is private to them. Use \"Ask for information\" to email them instead.", true);
    });
  }

  function adminDocRow(d) {
    return `
      <li class="vp-doc${d.scanStatus === "QUARANTINE" ? " vp-doc--quarantine" : ""}${d.isCurrent === false ? " vp-doc--superseded" : ""}">
        <span class="vp-doc-ic" aria-hidden="true">${ICONS.file}</span>
        <div class="vp-doc-main">
          <div class="vp-doc-name">${esc(d.name)}</div>
          <div class="vp-doc-meta">
            ${esc(d.kindLabel)} · ${esc(fileSize(d.sizeBytes))} · ${dateShort(d.createdAt)} · ${esc(d.uploadedBy || "")}
            ${d.scanStatus === "QUARANTINE" ? " · <strong>held for a check</strong>" : ""}
            ${d.isCurrent === false ? " · replaced" : ""}
          </div>
        </div>
        <div class="vp-doc-acts">
          ${d.scanStatus === "QUARANTINE" ? "" : `
            <a class="btn btn--ghost btn--sm" href="${escAttr(d.url)}" target="_blank" rel="noopener noreferrer">View</a>
            <a class="btn btn--ghost btn--sm" href="${escAttr(d.downloadUrl)}">${ICONS.download}</a>`}
        </div>
      </li>`;
  }

  /**
   * Which statuses each action is allowed from. This mirrors the table in
   * src/vp/workflow.js exactly, and deliberately offers nothing the server
   * would refuse — a button that fails is worse than a button that isn't
   * there. The server and the database both enforce the same table anyway.
   */
  const ACTION_FROM = {
    review: ["SUBMITTED"],
    information: ["SUBMITTED", "UNDER_REVIEW"],
    approve: ["SUBMITTED", "UNDER_REVIEW"],
    reject: ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED"],
    cancel: ["SUBMITTED", "UNDER_REVIEW", "INFORMATION_REQUIRED", "APPROVED", "PARTIALLY_PAID"],
    payment: ["APPROVED", "PARTIALLY_PAID"],
    correction: ["APPROVED", "PARTIALLY_PAID", "PAID"],
    send_to_office: ["APPROVED"],
    return_to_venues: ["APPROVED"]
  };

  /**
   * May this team do this at all? The server sent the list when we signed in,
   * and checks the very same list before acting — so this hides buttons that
   * would be refused rather than deciding anything itself.
   */
  function allowed(action) {
    return (me.can || []).includes(action);
  }

  /**
   * Payments there is still something left to correct on. A payment already
   * reversed in full has nothing to reverse, so offering it would only produce
   * a refusal from the server.
   */
  function correctablePayments() {
    return (current.payments || []).filter((p) => p.kind === "PAYMENT" && p.remainingPence > 0);
  }

  /** The actions available depend on where the request is in the workflow. */
  function drawActions() {
    const r = current.request;
    const area = $("action-area");
    const act = (id, label, cls) =>
      `<button type="button" class="btn ${cls || ""} btn--sm" data-act="${id}">${esc(label)}</button>`;
    // Both halves have to pass: the request has to be at the right point in
    // the workflow, AND this team has to be the one whose job it is.
    const can = (id) => allowed(id) && ACTION_FROM[id].includes(r.status);

    const buttons = [];
    if (can("review")) buttons.push(act("review", "Start reviewing"));
    if (can("information")) buttons.push(act("information", "Ask for information", "btn--ghost"));
    if (can("approve") && !current.selfApproval) buttons.push(act("approve", "Approve", "btn--success"));
    // The handover. Offered only once it is approved and still here.
    if (can("send_to_office") && r.canSendToOffice) {
      buttons.push(act("send_to_office", "Send to the church office", "btn--success"));
    }
    // Paying needs the handover as well as the right status: once the office
    // sends one back, the stage is VENUES again and the database refuses the
    // payment — so the button has to go with it, or it offers a refusal.
    if (can("payment") && r.stage === "OFFICE") {
      buttons.push(act("payment", "Record a payment", "btn--success"));
    }
    if (can("correction") && correctablePayments().length) {
      buttons.push(act("correction", "Correct a payment", "btn--ghost"));
    }
    if (can("return_to_venues") && r.canReturnToVenues) {
      buttons.push(act("return_to_venues", "Send back to the venues team", "btn--ghost"));
    }
    if (can("reject")) buttons.push(act("reject", "Reject", "btn--danger"));
    if (can("cancel")) buttons.push(act("cancel", "Cancel", "btn--danger"));
    if (allowed("approve") && r.duplicateState === "FLAGGED") {
      buttons.push(act("duplicate", "Not a duplicate", "btn--ghost"));
    }

    // When there is nothing to do, say why — "nothing here" reads as a bug
    // when the real answer is that the other team is holding it.
    const idle =
      r.stage === "DONE" ? "This request is closed. Nothing further to do."
      : r.status === "INFORMATION_REQUIRED" ? "Waiting on the requestor to reply."
      : r.stage === "OFFICE" && me.role === "venues"
        ? `Sent to the church office${r.sentToOfficeBy ? ` by ${esc(r.sentToOfficeBy)}` : ""}. They pay it from here — or send it back if something's wrong.`
      : r.stage === "VENUES" && me.role === "office"
        ? "The venues team are still checking this against the booking. It comes to the office once they approve it and send it on."
      : "Nothing for your team to do on this one.";

    area.innerHTML = buttons.length
      ? `<div class="vp-split mt">${buttons.join("")}</div>
         ${r.status === "INFORMATION_REQUIRED"
           ? `<p class="hint">Waiting on the requestor. Once they reply it comes back to review,
                and then it can be approved.</p>`
           : ""}
         <div id="act-form"></div>`
      : `<p class="hint mt">${idle}</p>`;

    area.querySelectorAll("[data-act]").forEach((button) => {
      button.addEventListener("click", () => actionForm(button.dataset.act));
    });
  }

  /**
   * Each action that needs words or money gets a small form, in place.
   * "Start reviewing" and "not a duplicate" are the only ones that can't be
   * done blind, so even those ask for a reason where the workflow requires it.
   */
  function actionForm(kind) {
    const r = current.request;
    const box = $("act-form");
    // One idempotency key per opening of the form, decided now rather than at
    // send time: a double-click, or a retry after a timeout that actually got
    // through, then carries the same key and pays the venue once.
    const formKey = crypto.randomUUID();

    const FORMS = {
      review: {
        title: "Start reviewing",
        body: `<p class="hint">This marks the request as being looked at and tells the requestor.</p>`,
        confirm: "Start reviewing",
        send: () => api(`/api/vp/admin/requests/${r.id}/review`, { method: "POST", body: {} })
      },
      information: {
        title: "Ask the requestor for information",
        body: `<div class="field" data-field="message">
                 <label for="a-message">What do you need?</label>
                 <textarea id="a-message" rows="4" placeholder="Be specific — this is emailed to them word for word."></textarea>
                 <div class="field-error"></div>
               </div>`,
        confirm: "Send the request",
        send: () => api(`/api/vp/admin/requests/${r.id}/information`, {
          method: "POST", body: { message: val("a-message") }
        })
      },
      approve: {
        title: "Approve this request",
        body: `<div class="field" data-field="approvedAmount">
                 <label for="a-amount">Amount to approve (£)</label>
                 <input id="a-amount" inputmode="decimal" value="${((r.requestedPence || 0) / 100).toFixed(2)}" />
                 <div class="field-error"></div>
               </div>
               <p class="hint">
                 They asked for ${money(r.requestedPence)}. Approve less if only part of it is going to be paid —
                 the rest stays unapproved rather than being quietly dropped.
               </p>
               <div class="field" data-field="note">
                 <label for="a-note">Note <span class="muted">(optional)</span></label>
                 <input id="a-note" />
                 <div class="field-error"></div>
               </div>`,
        confirm: "Approve",
        cls: "btn--success",
        send: () => api(`/api/vp/admin/requests/${r.id}/approve`, {
          method: "POST", body: { approvedAmount: val("a-amount"), note: val("a-note") }
        })
      },
      reject: {
        title: "Reject this request",
        body: `<div class="field" data-field="reason">
                 <label for="a-reason">Why?</label>
                 <textarea id="a-reason" rows="3"></textarea>
                 <div class="field-error"></div>
               </div>
               <p class="hint">The requestor is told what this says, so write it for them.</p>`,
        confirm: "Reject",
        cls: "btn--danger",
        send: () => api(`/api/vp/admin/requests/${r.id}/reject`, {
          method: "POST", body: { reason: val("a-reason") }
        })
      },
      cancel: {
        title: "Cancel this request",
        body: `<div class="field" data-field="reason">
                 <label for="a-reason">Why?</label>
                 <textarea id="a-reason" rows="3"></textarea>
                 <div class="field-error"></div>
               </div>
               ${r.paidPence ? `<div class="notice notice--warn">
                 <span class="notice-ic" aria-hidden="true">⚠️</span>
                 <div>${money(r.paidPence)} has already gone out. Cancelling releases the
                 ${money(r.outstandingPence)} still unpaid; it does not reverse what was paid.
                 Use "Correct a payment" for that.</div>
               </div>` : ""}`,
        confirm: "Cancel the request",
        cls: "btn--danger",
        send: () => api(`/api/vp/admin/requests/${r.id}/cancel`, {
          method: "POST", body: { reason: val("a-reason") }
        })
      },
      send_to_office: {
        title: "Send to the church office for payment",
        body: `<p class="hint">
                 You've checked this against the booking and approved
                 <strong>${money(r.approvedPence)}</strong>. Sending it on tells the church
                 office there's money to pay, and tells ${esc(r.requestor.firstName || "the requestor")}
                 who has it now. The office can't record a payment until you do this.
               </p>
               <div class="field" data-field="note">
                 <label for="a-note">Anything the office should know? <span class="opt">(optional)</span></label>
                 <textarea id="a-note" rows="2"
                   placeholder="Pay by the 15th, the venue holds the date until then."></textarea>
                 <div class="field-error"></div>
               </div>`,
        confirm: "Send to the church office",
        cls: "btn--success",
        send: () => api(`/api/vp/admin/requests/${r.id}/send-to-office`, {
          method: "POST", body: { note: val("a-note") }
        })
      },
      return_to_venues: {
        title: "Send back to the venues team",
        body: `<p class="hint">
                 This goes back to the venues team instead of being paid. Nothing is
                 cancelled and nothing is paid — it stays approved at
                 <strong>${money(r.approvedPence)}</strong> and waits with them.
               </p>
               <div class="field" data-field="reason">
                 <label for="a-reason">What's wrong with it?</label>
                 <textarea id="a-reason" rows="3"
                   placeholder="The invoice is for a different date to the booking."></textarea>
                 <div class="field-error"></div>
               </div>`,
        confirm: "Send it back",
        send: () => api(`/api/vp/admin/requests/${r.id}/return-to-venues`, {
          method: "POST", body: { reason: val("a-reason") }
        })
      },
      duplicate: {
        title: "Clear the duplicate flag",
        body: `<div class="field" data-field="reason">
                 <label for="a-reason">Why isn't it a duplicate?</label>
                 <textarea id="a-reason" rows="3"
                   placeholder="So the next person doesn't have to work it out again."></textarea>
                 <div class="field-error"></div>
               </div>`,
        confirm: "Clear the flag",
        send: () => api(`/api/vp/admin/requests/${r.id}/duplicate`, {
          method: "POST", body: { reason: val("a-reason") }
        })
      },
      payment: {
        title: "Record a payment",
        body: `<div class="vp-split">
                 <div class="field" data-field="amount">
                   <label for="a-amount">Amount paid (£)</label>
                   <input id="a-amount" inputmode="decimal" value="${((r.outstandingPence || 0) / 100).toFixed(2)}" />
                   <div class="field-error"></div>
                 </div>
                 <div class="field" data-field="paymentDate">
                   <label for="a-date">Date paid</label>
                   <input type="date" id="a-date" value="${new Date().toISOString().slice(0, 10)}" />
                   <div class="field-error"></div>
                 </div>
               </div>
               <div class="field" data-field="method">
                 <label for="a-method">How was it paid?</label>
                 <select id="a-method">${optionsFromMap(
                   me.labels.paymentMethods, "BANK_TRANSFER"
                 )}</select>
                 <div class="field-error"></div>
               </div>
               <div class="field" data-field="transactionReference">
                 <label for="a-txref">Transaction reference</label>
                 <input id="a-txref" placeholder="From the bank statement" />
                 <div class="field-error"></div>
               </div>
               <div class="field" data-field="comments">
                 <label for="a-comments">Note <span class="muted">(optional)</span></label>
                 <input id="a-comments" />
                 <div class="field-error"></div>
               </div>
               <p class="hint">
                 ${money(r.paidPence)} of ${money(r.approvedPence)} has been paid so far.
                 You can't record more than the approved amount.
               </p>`,
        confirm: "Record the payment",
        cls: "btn--success",
        send: () => api(`/api/vp/admin/requests/${r.id}/payments`, {
          method: "POST",
          body: {
            amount: val("a-amount"), paymentDate: val("a-date"), method: val("a-method"),
            transactionReference: val("a-txref"), comments: val("a-comments"),
            // Only sent once the server has raised the shared-reference
            // warning and the person has agreed to it.
            confirmSharedReference: !!($("a-shared") && $("a-shared").checked),
            idempotencyKey: formKey
          }
        })
      },
      correction: {
        title: "Correct a payment",
        body: `<p class="hint">
                 Nothing is overwritten. A correction is recorded alongside the original payment,
                 and both stay on the record.
               </p>
               <div class="field" data-field="originalPaymentId">
                 <label for="a-original">Which payment?</label>
                 <select id="a-original">${
                   correctablePayments()
                     .map((p) => `<option value="${escAttr(p.id)}">${
                       esc(`${money(p.amountPence)} on ${dateShort(p.paymentDate)}${
                         p.transactionReference ? ` — ${p.transactionReference}` : ""
                       }${p.remainingPence !== p.amountPence ? ` (${money(p.remainingPence)} left)` : ""}`)
                     }</option>`).join("")
                 }</select>
                 <div class="field-error"></div>
               </div>
               <div class="field" data-field="type">
                 <label for="a-type">What kind of correction?</label>
                 <select id="a-type">${optionsFromMap({
                   REVERSAL: "Reversal — the payment didn't happen or went back",
                   ADJUSTMENT: "Adjustment — the amount was wrong"
                 }, "REVERSAL")}</select>
                 <div class="field-error"></div>
               </div>
               <div class="field hide" data-field="amount" id="adjust-amount">
                 <label for="a-amount">Adjustment (£)</label>
                 <input id="a-amount" inputmode="decimal" placeholder="-50.00 to reduce, 50.00 to increase" />
                 <div class="field-error"></div>
               </div>
               <div class="field" data-field="effectiveDate">
                 <label for="a-date">Date it took effect</label>
                 <input type="date" id="a-date" value="${new Date().toISOString().slice(0, 10)}" />
                 <div class="field-error"></div>
               </div>
               <p class="hint">
                 Date this when it actually happened. A correction dated last March changes
                 last March's figures, which is what makes the reports trustworthy.
               </p>
               <div class="field" data-field="reason">
                 <label for="a-reason">Why?</label>
                 <textarea id="a-reason" rows="3"></textarea>
                 <div class="field-error"></div>
               </div>`,
        confirm: "Record the correction",
        send: () => api(`/api/vp/admin/requests/${r.id}/corrections`, {
          method: "POST",
          body: {
            originalPaymentId: val("a-original"), type: val("a-type"),
            amount: val("a-amount"), effectiveDate: val("a-date"), reason: val("a-reason"),
            idempotencyKey: formKey
          }
        })
      }
    };

    const spec = FORMS[kind];
    if (!spec) return;

    box.innerHTML = `
      <form class="gen-box mt" id="the-act" novalidate>
        <div class="gen-title">${esc(spec.title)}</div>
        ${spec.body}
        <div id="act-alert"></div>
        <div class="vp-split mt">
          <button type="submit" class="btn ${spec.cls || ""} btn--sm" id="act-go">${esc(spec.confirm)}</button>
          <button type="button" class="btn btn--ghost btn--sm" id="act-cancel">Never mind</button>
        </div>
      </form>`;
    enhance(box);
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });

    if (kind === "correction") {
      const typeSelect = $("a-type");
      const sync = () => $("adjust-amount").classList.toggle("hide", typeSelect.value !== "ADJUSTMENT");
      typeSelect.addEventListener("change", sync);
      sync();
    }

    $("act-cancel").addEventListener("click", () => {
      box.innerHTML = "";
    });

    $("the-act").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = $("the-act");
      clearErrors(form);
      alertBox($("act-alert"), "");
      busy($("act-go"), true, "Working…");
      try {
        const result = await spec.send();
        box.innerHTML = "";
        await reload();
        // The idempotency key had already been used — a double submit, or a
        // retry after a timeout that actually got through. Say so rather than
        // claiming to have recorded a second payment.
        toast(result && result.alreadyRecorded
          ? "That one was already recorded, so nothing was added."
          : `${spec.title} — done.`);
      } catch (err) {
        if (err.status === 409 && err.data && err.data.sharedReference) {
          // Two requests against the same bank reference: usually right (one
          // transfer covering two invoices), occasionally a mistake.
          alertBox($("act-alert"),
            `${err.message} If that's intended, tick the box below and record it again.`);
          if (!$("a-shared")) {
            $("act-alert").insertAdjacentHTML("afterend", `
              <label class="switch-row" for="a-shared">
                <input type="checkbox" id="a-shared" checked />
                Yes — one transfer covers more than one request
              </label>`);
          }
        } else if (err.status === 409 && err.data && err.data.transition) {
          // Somebody else moved it on while this form was open. Redraw from
          // the server rather than leaving stale buttons on the screen.
          alertBox($("act-alert"), `${err.message} Someone may have just changed it — reloading.`);
          await reload();
        } else if (err.fields) {
          showErrors(form, err.fields);
        } else {
          alertBox($("act-alert"), err.message);
        }
      } finally {
        busy($("act-go"), false);
      }
    });
  }

  // ───────────────────────────── payments ─────────────────────────────

  async function renderPayments() {
    const panel = $("panel-payments");
    spinner(panel, "Loading payments…");
    const q = query();
    const filters = { from: q.pFrom || "", to: q.pTo || "", q: q.pQ || "", limit: "200" };
    let data;
    try {
      data = await api(`/api/vp/admin/payments?${new URLSearchParams(filters)}`);
    } catch (err) {
      panel.innerHTML = "";
      handle(err);
      return;
    }
    loaded.payments = true;

    const net = data.payments.reduce((t, p) => t + p.amountPence, 0);
    panel.innerHTML = `
      <div class="vp-filters">
        <div style="grid-column:span 2;">
          <label for="p-q">Search</label>
          <input id="p-q" value="${escAttr(filters.q)}" placeholder="Reference, venue, transaction reference" />
        </div>
        <div><label for="p-from">From</label><input type="date" id="p-from" value="${escAttr(filters.from)}" /></div>
        <div><label for="p-to">To</label><input type="date" id="p-to" value="${escAttr(filters.to)}" /></div>
        <div class="vp-filter-acts">
          <button type="button" class="btn btn--ghost btn--sm" id="p-csv">CSV</button>
        </div>
      </div>

      <div class="vp-money-grid">
        <div class="vp-money-cell vp-money-cell--paid">
          <div class="k">Net cash out</div><div class="v">${money(net)}</div>
        </div>
        <div class="vp-money-cell">
          <div class="k">Lines</div><div class="v">${data.payments.length}</div>
        </div>
      </div>

      <section class="card mt">
        ${data.payments.length ? `<div class="table-scroll">
          <table class="vp-table">
            <thead><tr>
              <th>Date</th><th>Reference</th><th>Kind</th><th>Venue</th>
              <th>How</th><th>Transaction</th><th>Recorded by</th><th class="num">Amount</th>
            </tr></thead>
            <tbody>${data.payments.map((p) => `
              <tr>
                <td>${dateShort(p.paymentDate)}</td>
                <td><button type="button" class="vp-drill" data-request="${escAttr(p.requestId)}">
                  <span class="vp-ref">${esc(p.reference)}</span></button></td>
                <td>${esc(p.kindLabel || p.kind)}</td>
                <td>${esc(p.venueName || "")}</td>
                <td>${esc(p.methodLabel || p.method || "")}</td>
                <td>${esc(p.transactionReference || "")}</td>
                <td>${esc(p.recordedBy || "")}</td>
                <td class="num">${money(p.amountPence)}</td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>` : `<p class="empty">No payments match these filters.</p>`}
      </section>`;

    enhance(panel);
    panel.querySelectorAll("[data-request]").forEach((b) =>
      b.addEventListener("click", () => openRequest(b.dataset.request)));

    const apply = () => {
      setQuery({ ...query(), tab: "payments", pQ: val("p-q"), pFrom: val("p-from"), pTo: val("p-to") });
      renderPayments();
    };
    $("p-q").addEventListener("input", debounce(apply, 340));
    $("p-from").addEventListener("change", apply);
    $("p-to").addEventListener("change", apply);
    $("p-csv").addEventListener("click", () =>
      download(`/api/vp/admin/payments?${new URLSearchParams({ ...filters, format: "csv" })}`));
  }

  // ───────────────────────────── venues ─────────────────────────────

  async function renderVenues() {
    const panel = $("panel-venues");
    spinner(panel, "Loading the venue register…");
    const q = query();
    const status = q.vStatus || "ACTIVE";
    const search = q.vQ || "";
    let data;
    let dupes = { pairs: [] };
    try {
      [data, dupes] = await Promise.all([
        api(`/api/vp/admin/venues?${new URLSearchParams({ status, q: search, limit: "500" })}`),
        api("/api/vp/admin/venues/duplicates")
      ]);
    } catch (err) {
      panel.innerHTML = "";
      handle(err);
      return;
    }
    loaded.venues = true;

    panel.innerHTML = `
      ${dupes.pairs.length ? `
        <div class="notice notice--warn">
          <span class="notice-ic" aria-hidden="true">⚠️</span>
          <div>
            <strong>${plural(dupes.pairs.length, "pair")} of venues look like the same place.</strong>
            Merging keeps the history: every request and ledger line follows to the venue you keep.
          </div>
        </div>
        <section class="card">
          <h2>Possible duplicates</h2>
          <ul class="vp-docs">${dupes.pairs.map((p) => `
            <li class="vp-doc">
              <div class="vp-doc-main">
                <div class="vp-doc-name">${esc(p.a.name)} &nbsp;↔&nbsp; ${esc(p.b.name)}</div>
                <div class="vp-doc-meta">
                  ${esc([p.a.townCity, p.a.postcode].filter(Boolean).join(" "))} ·
                  ${esc([p.b.townCity, p.b.postcode].filter(Boolean).join(" "))} ·
                  ${Math.round((p.score || 0) * 100)}% match
                </div>
              </div>
              <div class="vp-doc-acts">
                <button type="button" class="btn btn--ghost btn--sm"
                        data-merge="${escAttr(p.a.id)}" data-into="${escAttr(p.b.id)}">Merge</button>
              </div>
            </li>`).join("")}
          </ul>
        </section>` : ""}

      <div class="vp-filters">
        <div style="grid-column:span 2;">
          <label for="v-q">Search</label>
          <input id="v-q" value="${escAttr(search)}" placeholder="Venue name, town or postcode" />
        </div>
        <div>
          <label for="v-status">Showing</label>
          <select id="v-status">${optionsFromMap(
            { ACTIVE: "Active", ARCHIVED: "Archived", MERGED: "Merged away", "": "All" }, status
          )}</select>
        </div>
      </div>

      <section class="card">
        <div class="vp-section-head">
          <div><h2>${plural(data.venues.length, "venue")}</h2></div>
        </div>
        ${data.venues.length ? data.venues.map((v) => `
          <button type="button" class="vp-row" data-venue="${escAttr(v.id)}">
            <div class="vp-row-main">
              <div class="vp-row-title">${esc(v.name)}
                ${v.status !== "ACTIVE" ? `<span class="badge badge--out">${esc(v.status.toLowerCase())}</span>` : ""}</div>
              <div class="vp-row-meta">${esc([v.addressLine1, v.townCity, v.postcode].filter(Boolean).join(", ")) || "No address"}</div>
            </div>
          </button>`).join("") : `<p class="empty">No venues match.</p>`}
      </section>

      <section class="card">
        <h2>Branches and departments</h2>
        <p class="hint">
          Branches come from the church's branch list. Neither can be deleted — switching one off
          takes it out of the form and leaves its history intact.
        </p>
        <div id="org"></div>
      </section>`;

    enhance(panel);
    panel.querySelectorAll("[data-venue]").forEach((row) =>
      row.addEventListener("click", () => openVenue(row.dataset.venue)));
    panel.querySelectorAll("[data-merge]").forEach((button) =>
      button.addEventListener("click", () => mergeVenues(button.dataset.merge, button.dataset.into)));

    const apply = () => {
      setQuery({ ...query(), tab: "venues", vQ: val("v-q"), vStatus: val("v-status") });
      renderVenues();
    };
    $("v-q").addEventListener("input", debounce(apply, 320));
    $("v-status").addEventListener("change", apply);

    renderOrg();
  }

  async function openVenue(id) {
    openPanel("Loading…", "");
    spinner($("panel-body"));
    let data;
    try {
      data = await api(`/api/vp/admin/venues/${id}`);
    } catch (err) {
      $("panel-body").innerHTML = `<div class="alert alert--error">${esc(err.message)}</div>`;
      return;
    }
    const v = data.venue;
    $("panel-title").textContent = v.name;
    $("panel-sub").textContent = [v.townCity, v.postcode].filter(Boolean).join(" · ");

    $("panel-body").innerHTML = `
      <div class="vp-money-grid">
        <div class="vp-money-cell"><div class="k">Requests</div><div class="v">${data.usage.requests}</div></div>
        <div class="vp-money-cell"><div class="k">Committed</div><div class="v">${money(data.usage.committedPence)}</div></div>
      </div>

      <form id="venue-form" novalidate>
        <div class="field" data-field="name">
          <label for="v-name">Name</label>
          <input id="v-name" value="${escAttr(v.name)}" />
          <div class="field-error"></div>
        </div>
        <div class="field" data-field="addressLine1">
          <label for="v-addr">Address</label>
          <input id="v-addr" value="${escAttr(v.addressLine1 || "")}" />
          <div class="field-error"></div>
        </div>
        <div class="vp-split">
          <div class="field" data-field="townCity">
            <label for="v-town">Town or city</label>
            <input id="v-town" value="${escAttr(v.townCity || "")}" />
            <div class="field-error"></div>
          </div>
          <div class="field" data-field="postcode">
            <label for="v-pc">Postcode</label>
            <input id="v-pc" value="${escAttr(v.postcode || "")}" />
            <div class="field-error"></div>
          </div>
        </div>
        <div class="vp-split">
          <div class="field" data-field="contactName">
            <label for="v-cn">Contact</label>
            <input id="v-cn" value="${escAttr(v.contactName || "")}" />
            <div class="field-error"></div>
          </div>
          <div class="field" data-field="contactEmail">
            <label for="v-ce">Contact email</label>
            <input type="email" id="v-ce" value="${escAttr(v.contactEmail || "")}" />
            <div class="field-error"></div>
          </div>
        </div>
        <div id="venue-form-alert"></div>
        <button type="submit" class="btn btn--sm" id="v-save">Save</button>
      </form>

      <h2 class="mt">Other names it goes by</h2>
      <p class="hint">An alias makes the venue findable under a name people actually use.</p>
      <ul class="vp-docs" id="aliases">${
        data.aliases.length
          ? data.aliases.map((a) => `
              <li class="vp-doc">
                <div class="vp-doc-main"><div class="vp-doc-name">${esc(a.alias)}</div></div>
                <div class="vp-doc-acts">
                  <button type="button" class="btn btn--danger btn--sm" data-alias="${escAttr(a.id)}">Remove</button>
                </div>
              </li>`).join("")
          : `<li class="empty">None.</li>`
      }</ul>
      <form id="alias-form" class="vp-split mt" novalidate>
        <input id="alias-new" placeholder="Another name for this venue" />
        <button type="submit" class="btn btn--ghost btn--sm">Add</button>
      </form>

      <h2 class="mt">${v.status === "ACTIVE" ? "Archive" : "Bring back"} this venue</h2>
      <p class="hint">
        ${v.status === "ACTIVE"
          ? "Archiving takes it off the form. Its history stays exactly as it is."
          : "This venue is archived. Bringing it back puts it on the form again."}
      </p>
      <button type="button" class="btn btn--${v.status === "ACTIVE" ? "danger" : "ghost"} btn--sm" id="v-status-btn">
        ${v.status === "ACTIVE" ? "Archive" : "Bring back"}
      </button>`;

    $("venue-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      busy($("v-save"), true, "Saving…");
      try {
        await api(`/api/vp/admin/venues/${id}`, {
          method: "PUT",
          body: {
            name: val("v-name"), addressLine1: val("v-addr"), townCity: val("v-town"),
            postcode: val("v-pc"), contactName: val("v-cn"), contactEmail: val("v-ce"),
            countryCode: v.countryCode || "GB"
          }
        });
        toast("Venue saved.");
        delete loaded.venues;
        openVenue(id);
      } catch (err) {
        if (err.fields) showErrors($("venue-form"), err.fields);
        else alertBox($("venue-form-alert"), err.message);
      } finally {
        busy($("v-save"), false);
      }
    });

    $("alias-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        await api(`/api/vp/admin/venues/${id}/aliases`, { method: "POST", body: { alias: val("alias-new") } });
        openVenue(id);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $("panel-body").querySelectorAll("[data-alias]").forEach((button) => {
      button.addEventListener("click", async () => {
        try {
          await api(`/api/vp/admin/venues/${id}/aliases/${button.dataset.alias}`, { method: "DELETE" });
          openVenue(id);
        } catch (err) {
          toast(err.message, true);
        }
      });
    });

    $("v-status-btn").addEventListener("click", async () => {
      const next = v.status === "ACTIVE" ? "ARCHIVED" : "ACTIVE";
      try {
        await api(`/api/vp/admin/venues/${id}/status`, { method: "POST", body: { status: next } });
        toast(next === "ARCHIVED" ? "Venue archived." : "Venue is active again.");
        delete loaded.venues;
        closePanel();
        renderVenues();
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  async function mergeVenues(sourceId, targetId) {
    if (!window.confirm(
      "Merge these two venues?\n\n" +
      "Every request and every ledger line moves to the venue you keep, and the reports roll up " +
      "to it from now on. This can't be undone."
    )) return;
    try {
      const result = await api(`/api/vp/admin/venues/${sourceId}/merge`, {
        method: "POST", body: { targetId }
      });
      toast(`Merged. ${plural(result.requestsAffected || 0, "request")} moved.`);
      delete loaded.venues;
      renderVenues();
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function renderOrg() {
    const box = $("org");
    if (!box) return;
    spinner(box);
    let data;
    try {
      data = await api("/api/vp/admin/org");
    } catch (err) {
      box.innerHTML = `<div class="alert alert--error">${esc(err.message)}</div>`;
      return;
    }

    const list = (kind, units) => `
      <h3 style="font-size:.95rem;margin:14px 0 6px;">${kind === "branch" ? "Branches" : "Departments"}</h3>
      <ul class="vp-docs">${units.map((u) => `
        <li class="vp-doc${u.isActive ? "" : " vp-doc--superseded"}">
          <div class="vp-doc-main">
            <div class="vp-doc-name">${esc(u.name)}</div>
            <div class="vp-doc-meta">${plural(u.requests, "request")}${u.isActive ? "" : " · switched off"}</div>
          </div>
          <div class="vp-doc-acts">
            <button type="button" class="btn btn--ghost btn--sm"
                    data-toggle="${escAttr(kind)}:${escAttr(u.id)}:${u.isActive ? "0" : "1"}">
              ${u.isActive ? "Switch off" : "Switch on"}
            </button>
          </div>
        </li>`).join("")}
      </ul>
      <form class="vp-split mt" data-add="${escAttr(kind)}">
        <input placeholder="New ${kind} name" />
        <button type="submit" class="btn btn--ghost btn--sm">Add</button>
      </form>`;

    box.innerHTML = list("branch", data.branches) + list("department", data.departments);

    box.querySelectorAll("[data-toggle]").forEach((button) => {
      button.addEventListener("click", async () => {
        const [kind, id, on] = button.dataset.toggle.split(":");
        try {
          await api(`/api/vp/admin/org/${kind}/${id}`, { method: "PUT", body: { isActive: on === "1" } });
          renderOrg();
        } catch (err) {
          toast(err.message, true);
        }
      });
    });

    box.querySelectorAll("[data-add]").forEach((form) => {
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const input = form.querySelector("input");
        try {
          await api(`/api/vp/admin/org/${form.dataset.add}`, { method: "POST", body: { name: input.value } });
          input.value = "";
          renderOrg();
        } catch (err) {
          toast(err.message, true);
        }
      });
    });
  }

  // ───────────────────────────── settings ─────────────────────────────

  // The labels, help text and order all come from the server, which reads them
  // straight off SETTING_DEFS. The page used to keep its own copy, so a
  // setting added on the server stayed invisible here until someone
  // remembered to add it in both places — and officeEmail proved nobody does.
  async function renderSettings() {
    const panel = $("panel-settings");
    spinner(panel, "Loading settings…");
    let data;
    try {
      data = await api("/api/vp/admin/settings");
    } catch (err) {
      panel.innerHTML = "";
      handle(err);
      return;
    }
    loaded.settings = true;

    const s = data.settings;
    // An older Worker won't send fields; fall back to whatever the settings
    // object itself has rather than rendering an empty form.
    const fields = Array.isArray(data.fields) && data.fields.length
      ? data.fields
      : Object.keys(s).map((key) => ({ key, label: key, help: "" }));
    panel.innerHTML = `
      <section class="card">
        <h2>Settings</h2>
        <p class="hint">These apply to everyone. Changes are recorded in the audit log with your name.</p>
        <form id="settings-form" novalidate>
          ${fields.map((f) => {
            const value = s[f.key];
            const isBool = typeof value === "boolean";
            if (isBool) {
              return `
                <label class="switch-row" for="s-${escAttr(f.key)}">
                  <input type="checkbox" id="s-${escAttr(f.key)}" ${value ? "checked" : ""} />
                  <span>${esc(f.label)}<br>
                    <span class="muted" style="font-weight:400;font-size:.84rem;">${esc(f.help || "")}</span>
                  </span>
                </label>`;
            }
            return `
              <div class="field" data-field="${escAttr(f.key)}">
                <label for="s-${escAttr(f.key)}">${esc(f.label)}</label>
                <input id="s-${escAttr(f.key)}" value="${escAttr(value == null ? "" : value)}"
                       ${typeof value === "number" ? 'inputmode="decimal"' : ""} />
                <div class="hint" style="margin:5px 0 0;">${esc(f.help || "")}</div>
                <div class="field-error"></div>
              </div>`;
          }).join("")}
          <div id="settings-alert"></div>
          <button type="submit" class="btn mt" id="settings-btn">Save the settings</button>
        </form>
      </section>

      <section class="card">
        <div class="vp-section-head">
          <div><h2>Emails waiting to go out</h2>
          <p>Queued in the same transaction as the change that caused them, then sent by the cron.</p></div>
          <button type="button" class="btn btn--ghost btn--sm" id="outbox-refresh">Refresh</button>
        </div>
        <div id="outbox"></div>
      </section>`;

    $("settings-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = $("settings-form");
      clearErrors(form);
      alertBox($("settings-alert"), "");
      busy($("settings-btn"), true, "Saving…");
      const body = {};
      fields.forEach((f) => {
        const input = $(`s-${f.key}`);
        if (!input) return;
        body[f.key] = input.type === "checkbox" ? input.checked : input.value.trim();
      });
      try {
        const result = await api("/api/vp/admin/settings", { method: "PUT", body });
        toast("Settings saved.");
        // The dashboard depends on the financial year and the due-soon window.
        delete loaded.dashboard;
        delete loaded.queue;
        if (result.settings) data.settings = result.settings;
      } catch (err) {
        if (err.fields) showErrors(form, err.fields);
        else alertBox($("settings-alert"), err.message);
      } finally {
        busy($("settings-btn"), false);
      }
    });

    $("outbox-refresh").addEventListener("click", renderOutbox);
    renderOutbox();
  }

  async function renderOutbox() {
    const box = $("outbox");
    if (!box) return;
    spinner(box);
    let data;
    try {
      data = await api("/api/vp/admin/outbox?limit=50");
    } catch (err) {
      box.innerHTML = `<div class="alert alert--error">${esc(err.message)}</div>`;
      return;
    }
    box.innerHTML = data.emails.length
      ? `<div class="table-scroll">
          <table class="vp-table">
            <thead><tr><th>When</th><th>To</th><th>About</th><th>Status</th><th>Tries</th><th></th></tr></thead>
            <tbody>${data.emails.map((e) => `
              <tr>
                <td>${dateTime(e.createdAt)}</td>
                <td>${esc(e.toEmail)}</td>
                <td>${esc(e.subject || e.template)}</td>
                <td>${esc(data.statuses[e.status] || e.status)}${
                  e.lastError ? `<br><span class="muted" style="font-size:.78rem;">${esc(e.lastError)}</span>` : ""
                }</td>
                <td class="num">${e.attempts}</td>
                <td>${e.status === "FAILED"
                  ? `<button type="button" class="btn btn--ghost btn--sm" data-retry="${escAttr(e.id)}">Try again</button>`
                  : ""}</td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>`
      : `<p class="empty">Nothing waiting.</p>`;

    box.querySelectorAll("[data-retry]").forEach((button) => {
      button.addEventListener("click", async () => {
        try {
          await api(`/api/vp/admin/outbox/${button.dataset.retry}/retry`, { method: "POST" });
          toast("Queued to try again.");
          renderOutbox();
        } catch (err) {
          toast(err.message, true);
        }
      });
    });
  }

  // ───────────────────────────── the audit log ─────────────────────────────

  async function renderAudit() {
    const panel = $("panel-audit");
    spinner(panel, "Loading the audit log…");
    const q = query();
    const filters = { from: q.aFrom || "", to: q.aTo || "", reference: q.aRef || "", limit: "200" };
    let data;
    try {
      data = await api(`/api/vp/admin/audit?${new URLSearchParams(filters)}`);
    } catch (err) {
      panel.innerHTML = "";
      handle(err);
      return;
    }
    loaded.audit = true;

    panel.innerHTML = `
      <div class="notice notice--info">
        <span class="notice-ic" aria-hidden="true">🔒</span>
        <div>
          <strong>This log is append-only.</strong>
          The database refuses to change or delete an entry — including from the console — so what
          you see here is what happened.
        </div>
      </div>

      <div class="vp-filters">
        <div><label for="a-ref">Reference</label><input id="a-ref" value="${escAttr(filters.reference)}" placeholder="VPR-2026-00001" /></div>
        <div><label for="a-from">From</label><input type="date" id="a-from" value="${escAttr(filters.from)}" /></div>
        <div><label for="a-to">To</label><input type="date" id="a-to" value="${escAttr(filters.to)}" /></div>
        <div class="vp-filter-acts"><button type="button" class="btn btn--ghost btn--sm" id="a-csv">CSV</button></div>
      </div>

      <section class="card">
        ${data.entries.length ? `<div class="table-scroll">
          <table class="vp-table">
            <thead><tr><th>When</th><th>Who</th><th>What</th><th>Reference</th><th>IP</th></tr></thead>
            <tbody>${data.entries.map((e) => `
              <tr>
                <td>${dateTime(e.createdAt)}</td>
                <td>${esc(e.actorName || e.actorKind)}<br><span class="muted" style="font-size:.78rem;">${esc(e.actorKind)}</span></td>
                <td>${esc(e.summary || e.action)}<br><span class="muted" style="font-size:.78rem;">${esc(e.action)}</span></td>
                <td><span class="vp-ref">${esc(e.requestReference || "")}</span></td>
                <td><span class="muted" style="font-size:.78rem;">${esc(e.ip || "")}</span></td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>` : `<p class="empty">Nothing in the log for these filters.</p>`}
      </section>`;

    enhance(panel);
    const apply = () => {
      setQuery({ ...query(), tab: "audit", aRef: val("a-ref"), aFrom: val("a-from"), aTo: val("a-to") });
      renderAudit();
    };
    $("a-ref").addEventListener("input", debounce(apply, 360));
    $("a-from").addEventListener("change", apply);
    $("a-to").addEventListener("change", apply);
    $("a-csv").addEventListener("click", () =>
      download(`/api/vp/admin/audit?${new URLSearchParams({ ...filters, format: "csv" })}`));
  }

  boot();
})();
