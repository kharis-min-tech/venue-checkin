"use strict";
/*
 * Charts for the finance dashboard, in hand-written SVG.
 *
 * No charting library: the whole feature is four chart types, and a library
 * would be a larger download than the rest of the page put together. More to
 * the point, these need things charting libraries are usually bad at —
 * keyboard-reachable tooltips, a "show as a table" that is the same data
 * rather than an export of it, and no horizontal scrolling at 390px.
 *
 * Every chart:
 *   - scales to its container with viewBox + preserveAspectRatio, so there is
 *     no width to get wrong on a phone;
 *   - puts each value in a focusable element with its own aria-label, so a
 *     screen reader and a keyboard both reach every figure;
 *   - renders a <details> table underneath holding exactly the same numbers;
 *   - calls back on click, so a column drills down like every other figure.
 *
 * window.VPCharts.columns(el, spec)
 * window.VPCharts.bars(el, spec)
 * window.VPCharts.lines(el, spec)
 */
(function () {
  const { esc, money, moneyShort } = window.VP;
  const NS = "http://www.w3.org/2000/svg";

  const COLOURS = {
    requested: "var(--viz-requested)",
    approved: "var(--viz-approved)",
    paid: "var(--viz-paid)",
    accent: "var(--viz-accent)",
    context: "var(--viz-context)",
    scheduled: "var(--viz-scheduled)",
    critical: "var(--viz-critical)"
  };

  const el = (name, attrs, text) => {
    const node = document.createElementNS(NS, name);
    Object.keys(attrs || {}).forEach((k) => node.setAttribute(k, attrs[k]));
    if (text !== undefined) node.textContent = text;
    return node;
  };

  /**
   * A "nice" top to the axis, so the gridlines land on round money rather than
   * on £8,431.33.
   */
  function niceMax(value) {
    if (value <= 0) return 100;
    const magnitude = Math.pow(10, Math.floor(Math.log10(value)));
    const scaled = value / magnitude;
    const step = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 2.5 ? 2.5 : scaled <= 5 ? 5 : 10;
    return step * magnitude;
  }

  /** One tooltip element per chart, positioned over the SVG. */
  function makeTip(container) {
    const tip = document.createElement("div");
    tip.className = "vp-tip";
    tip.setAttribute("role", "status");
    container.appendChild(tip);

    let hideTimer = null;
    return {
      show(html, x, y) {
        clearTimeout(hideTimer);
        tip.innerHTML = html;
        tip.classList.add("show");
        // Measure after filling, then keep it inside the container.
        const bounds = container.getBoundingClientRect();
        const w = tip.offsetWidth;
        const h = tip.offsetHeight;
        const left = Math.min(Math.max(4, x - w / 2), Math.max(4, bounds.width - w - 4));
        const top = y - h - 10 < 0 ? y + 14 : y - h - 10;
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
      },
      hide() {
        hideTimer = setTimeout(() => tip.classList.remove("show"), 60);
      }
    };
  }

  /** Where in the container a point of the SVG lands, for the tooltip. */
  function toContainer(svg, container, x, y) {
    const sb = svg.getBoundingClientRect();
    const cb = container.getBoundingClientRect();
    const vb = svg.viewBox.baseVal;
    const scale = sb.width / (vb.width || 1);
    return {
      x: (sb.left - cb.left) + x * scale,
      y: (sb.top - cb.top) + y * scale
    };
  }

  function legend(series) {
    if (series.length < 2) return "";
    return `<div class="vp-chart-legend">${series.map((s) =>
      `<span><i style="background:${COLOURS[s.colour] || s.colour}"></i>${esc(s.label)}</span>`
    ).join("")}</div>`;
  }

  /**
   * The same figures as a table, in a <details>.
   *
   * Not an afterthought: a table is the better format for comparing two
   * particular months, for copying a figure into an email, and for anybody a
   * chart doesn't serve. It holds the exact values, not the rounded ones the
   * axis shows.
   */
  function asTable(rows, series, { rowHeading = "Period", totals = true } = {}) {
    const head = `<tr><th>${esc(rowHeading)}</th>${series.map((s) => `<th class="num">${esc(s.label)}</th>`).join("")}</tr>`;
    const body = rows.map((row) =>
      `<tr><td class="vp-row-head">${esc(row.label)}</td>${series.map((s) =>
        `<td class="num">${money(row[s.key])}</td>`
      ).join("")}</tr>`
    ).join("");
    const foot = totals
      ? `<tfoot><tr><td>Total</td>${series.map((s) =>
          `<td class="num">${money(rows.reduce((t, r) => t + (Number(r[s.key]) || 0), 0))}</td>`
        ).join("")}</tr></tfoot>`
      : "";
    return `
      <details class="vp-as-table">
        <summary>Show as a table</summary>
        <div class="table-scroll mt">
          <table class="vp-table">
            <thead>${head}</thead>
            <tbody>${body}</tbody>
            ${foot}
          </table>
        </div>
      </details>`;
  }

  /** Attach hover and keyboard behaviour to one value's hit area. */
  function wire(node, { svg, container, tip, html, x, y, onPick, label }) {
    node.classList.add("vp-bar-hit");
    node.setAttribute("tabindex", "0");
    node.setAttribute("role", onPick ? "button" : "img");
    node.setAttribute("aria-label", label);

    const show = () => {
      const point = toContainer(svg, container, x, y);
      tip.show(html, point.x, point.y);
    };
    node.addEventListener("mouseenter", show);
    node.addEventListener("mousemove", show);
    node.addEventListener("mouseleave", () => tip.hide());
    // The same tooltip for a keyboard user, which is the part a title
    // attribute or a CSS :hover trick never gives you.
    node.addEventListener("focus", show);
    node.addEventListener("blur", () => tip.hide());
    if (onPick) {
      node.addEventListener("click", onPick);
      node.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPick();
        }
      });
    }
  }

  /**
   * Grouped columns: the monthly trends chart.
   *
   * spec = {
   *   rows:   [{ key, label, <series keys>… }],
   *   series: [{ key, label, colour }],
   *   height, rowHeading, onPick(row, series)
   * }
   */
  function columns(container, spec) {
    const rows = spec.rows || [];
    const series = spec.series || [];
    container.innerHTML = legend(series) + `<div class="vp-chart"></div>` +
      asTable(rows, series, { rowHeading: spec.rowHeading, totals: spec.totals !== false });
    const chart = container.querySelector(".vp-chart");
    if (!rows.length) {
      chart.innerHTML = `<p class="empty">Nothing to show for this period.</p>`;
      return;
    }

    const W = 760;
    const H = spec.height || 260;
    const pad = { top: 14, right: 8, bottom: 30, left: 52 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const peak = Math.max(1, ...rows.flatMap((r) => series.map((s) => Number(r[s.key]) || 0)));
    const top = niceMax(peak);
    const yOf = (v) => pad.top + plotH - (Math.max(0, Number(v) || 0) / top) * plotH;

    const svg = el("svg", {
      viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none",
      style: `height:${H}px`, role: "group",
      "aria-label": spec.ariaLabel || "Monthly totals"
    });

    // Gridlines and the money axis.
    for (let i = 0; i <= 4; i++) {
      const value = (top / 4) * i;
      const y = yOf(value);
      svg.appendChild(el("line", { class: "vp-chart-grid", x1: pad.left, x2: W - pad.right, y1: y, y2: y }));
      svg.appendChild(el("text", {
        class: "vp-chart-axis", x: pad.left - 8, y: y + 4, "text-anchor": "end"
      }, moneyShort(value)));
    }

    const tip = makeTip(chart);
    const groupW = plotW / rows.length;
    const gap = Math.min(10, groupW * 0.18);
    const barW = Math.max(2, (groupW - gap) / series.length);

    rows.forEach((row, ri) => {
      const groupX = pad.left + ri * groupW + gap / 2;

      series.forEach((s, si) => {
        const value = Number(row[s.key]) || 0;
        const y = yOf(value);
        const h = Math.max(value > 0 ? 1.5 : 0, pad.top + plotH - y);
        const x = groupX + si * barW;

        const bar = el("rect", {
          x: x.toFixed(2), y: y.toFixed(2),
          width: Math.max(1, barW - 1).toFixed(2), height: h.toFixed(2),
          rx: Math.min(2, barW / 3), fill: COLOURS[s.colour] || s.colour
        });
        wire(bar, {
          svg, container: chart, tip,
          x: x + barW / 2, y,
          label: `${row.label}, ${s.label}: ${money(value)}`,
          html: `<strong>${esc(row.label)}</strong>` + series.map((other) =>
            `<span class="vp-tip-row"><span><i style="background:${COLOURS[other.colour] || other.colour}"></i>${esc(other.label)}</span><span>${money(row[other.key])}</span></span>`
          ).join(""),
          onPick: spec.onPick ? () => spec.onPick(row, s) : null
        });
        svg.appendChild(bar);
      });

      // Labels thin out rather than overlap on a narrow screen.
      const every = rows.length > 8 ? 2 : 1;
      if (ri % every === 0 || ri === rows.length - 1) {
        svg.appendChild(el("text", {
          class: "vp-chart-axis", x: (groupX + (groupW - gap) / 2).toFixed(2),
          y: H - 10, "text-anchor": "middle"
        }, String(row.label).replace(/ \d{4}$/, "")));
      }
    });

    svg.appendChild(el("line", {
      class: "vp-chart-zero", x1: pad.left, x2: W - pad.right,
      y1: pad.top + plotH, y2: pad.top + plotH
    }));
    chart.appendChild(svg);
  }

  /**
   * Horizontal bars: spending by branch, by venue, and the outstanding
   * commitments by age. Horizontal because the labels are names, and a name
   * does not fit under a vertical column on a phone.
   */
  function bars(container, spec) {
    const rows = spec.rows || [];
    const series = spec.series || [{ key: "value", label: spec.valueLabel || "Amount", colour: "paid" }];
    container.innerHTML = `<div class="vp-chart"></div>` +
      asTable(rows, series, { rowHeading: spec.rowHeading || "Name", totals: spec.totals !== false });
    const chart = container.querySelector(".vp-chart");
    if (!rows.length) {
      chart.innerHTML = `<p class="empty">Nothing to show for this period.</p>`;
      return;
    }

    const W = 760;
    const rowH = 34;
    const pad = { top: 6, right: 70, bottom: 6, left: 0 };
    const labelW = 210;
    const H = pad.top + pad.bottom + rows.length * rowH;
    const plotW = W - labelW - pad.right;
    const key = series[0].key;
    const top = niceMax(Math.max(1, ...rows.map((r) => Math.abs(Number(r[key]) || 0))));

    const svg = el("svg", {
      viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none",
      style: `height:${H}px`, role: "group",
      "aria-label": spec.ariaLabel || "Totals by name"
    });
    const tip = makeTip(chart);

    rows.forEach((row, i) => {
      const y = pad.top + i * rowH;
      const value = Number(row[key]) || 0;
      const w = Math.max(value !== 0 ? 2 : 0, (Math.abs(value) / top) * plotW);

      // The name, clipped rather than wrapped, with the full text in the
      // tooltip and in the table below.
      const name = String(row.label);
      svg.appendChild(el("text", {
        class: "vp-chart-axis", x: 0, y: y + rowH / 2 + 4,
        style: "font-size:12px;fill:var(--viz-ink)"
      }, name.length > 30 ? `${name.slice(0, 29)}…` : name));

      const bar = el("rect", {
        x: labelW, y: y + 7, width: w.toFixed(2), height: rowH - 14,
        rx: 3, fill: row.colour ? (COLOURS[row.colour] || row.colour) : (COLOURS[series[0].colour] || series[0].colour)
      });
      wire(bar, {
        svg, container: chart, tip,
        x: labelW + w, y: y + 7,
        label: `${name}: ${money(value)}`,
        html: `<strong>${esc(name)}</strong>` + series.map((s) =>
          `<span class="vp-tip-row"><span>${esc(s.label)}</span><span>${money(row[s.key])}</span></span>`
        ).join("") + (row.count !== undefined
          ? `<span class="vp-tip-row"><span>Requests</span><span>${row.count}</span></span>` : ""),
        onPick: spec.onPick ? () => spec.onPick(row) : null
      });
      svg.appendChild(bar);

      svg.appendChild(el("text", {
        class: "vp-chart-axis", x: W - pad.right + 6, y: y + rowH / 2 + 4,
        style: "font-size:12px;fill:var(--viz-ink);font-weight:600"
      }, moneyShort(value)));
    });

    chart.appendChild(svg);
  }

  /**
   * A line per series: the year-on-year comparison, where the shape of the
   * year matters more than the individual months.
   */
  function lines(container, spec) {
    const rows = spec.rows || [];
    const series = spec.series || [];
    container.innerHTML = legend(series) + `<div class="vp-chart"></div>` +
      asTable(rows, series, { rowHeading: spec.rowHeading, totals: spec.totals !== false });
    const chart = container.querySelector(".vp-chart");
    if (rows.length < 2) {
      chart.innerHTML = `<p class="empty">Not enough history to compare yet.</p>`;
      return;
    }

    const W = 760;
    const H = spec.height || 240;
    const pad = { top: 14, right: 14, bottom: 30, left: 52 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;
    const peak = Math.max(1, ...rows.flatMap((r) => series.map((s) => Number(r[s.key]) || 0)));
    const top = niceMax(peak);
    const xOf = (i) => pad.left + (rows.length === 1 ? plotW / 2 : (i / (rows.length - 1)) * plotW);
    const yOf = (v) => pad.top + plotH - (Math.max(0, Number(v) || 0) / top) * plotH;

    const svg = el("svg", {
      viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none",
      style: `height:${H}px`, role: "group", "aria-label": spec.ariaLabel || "Trends"
    });

    for (let i = 0; i <= 4; i++) {
      const value = (top / 4) * i;
      const y = yOf(value);
      svg.appendChild(el("line", { class: "vp-chart-grid", x1: pad.left, x2: W - pad.right, y1: y, y2: y }));
      svg.appendChild(el("text", {
        class: "vp-chart-axis", x: pad.left - 8, y: y + 4, "text-anchor": "end"
      }, moneyShort(value)));
    }

    const tip = makeTip(chart);

    series.forEach((s) => {
      const points = rows.map((row, i) => `${xOf(i).toFixed(2)},${yOf(row[s.key]).toFixed(2)}`).join(" ");
      svg.appendChild(el("polyline", {
        points, fill: "none", stroke: COLOURS[s.colour] || s.colour,
        "stroke-width": 2.5, "stroke-linejoin": "round", "stroke-linecap": "round"
      }));
    });

    rows.forEach((row, i) => {
      const x = xOf(i);
      series.forEach((s) => {
        const y = yOf(row[s.key]);
        const dot = el("circle", {
          cx: x.toFixed(2), cy: y.toFixed(2), r: 4.5,
          fill: "var(--surface)", stroke: COLOURS[s.colour] || s.colour, "stroke-width": 2.5
        });
        wire(dot, {
          svg, container: chart, tip, x, y,
          label: `${row.label}, ${s.label}: ${money(row[s.key])}`,
          html: `<strong>${esc(row.label)}</strong>` + series.map((other) =>
            `<span class="vp-tip-row"><span><i style="background:${COLOURS[other.colour] || other.colour}"></i>${esc(other.label)}</span><span>${money(row[other.key])}</span></span>`
          ).join(""),
          onPick: spec.onPick ? () => spec.onPick(row, s) : null
        });
        svg.appendChild(dot);
      });

      const every = rows.length > 8 ? 2 : 1;
      if (i % every === 0 || i === rows.length - 1) {
        svg.appendChild(el("text", {
          class: "vp-chart-axis", x: x.toFixed(2), y: H - 10, "text-anchor": "middle"
        }, String(row.label).replace(/ \d{4}$/, "")));
      }
    });

    svg.appendChild(el("line", {
      class: "vp-chart-zero", x1: pad.left, x2: W - pad.right,
      y1: pad.top + plotH, y2: pad.top + plotH
    }));
    chart.appendChild(svg);
  }

  window.VPCharts = { columns, bars, lines, COLOURS, niceMax };
})();
