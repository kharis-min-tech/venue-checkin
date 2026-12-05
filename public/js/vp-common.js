"use strict";
/*
 * Shared front-end helpers for Venue Payments.
 *
 * Plain script, no build step, no framework — the same way the rest of
 * public/js works. Everything hangs off window.VP.
 *
 * The rules this file exists to keep in one place:
 *   - every value from the server is escaped before it reaches innerHTML;
 *   - money is formatted from integer pence, never parsed from a string;
 *   - field errors are shown against the input the server named.
 */
(function () {
  // ───────────────────────────── escaping ─────────────────────────────

  // Venue names, event names and comments are typed by the public. Everything
  // interpolated into HTML goes through here. The one exception is markup this
  // file builds itself, which contains no outside data.
  const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (v) => String(v === null || v === undefined ? "" : v).replace(/[&<>"']/g, (c) => ESCAPES[c]);
  const escAttr = esc;

  // ───────────────────────────── the API ─────────────────────────────

  /**
   * One place for every call. Returns the parsed body on success and throws an
   * Error carrying .status, .fields and .data on failure, so a caller can
   * decide between "show this against a field" and "show this as an alert".
   */
  async function api(path, options) {
    const opts = options || {};
    const init = { method: opts.method || "GET", headers: {} };
    if (opts.body !== undefined) {
      if (opts.body instanceof FormData) {
        init.body = opts.body;
      } else {
        init.headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(opts.body);
      }
    }
    let response;
    try {
      response = await fetch(path, init);
    } catch (networkError) {
      const err = new Error("We couldn't reach the server. Please check your connection and try again.");
      err.status = 0;
      throw err;
    }

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!response.ok) {
      const err = new Error((data && data.error) || "Something went wrong. Please try again.");
      err.status = response.status;
      err.fields = (data && data.fields) || null;
      err.data = data;
      throw err;
    }
    return data;
  }

  /** A CSV or file download, started without leaving the page. */
  function download(path) {
    const a = document.createElement("a");
    a.href = path;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // ───────────────────────────── formatting ─────────────────────────────

  const GBP = new Intl.NumberFormat("en-GB", {
    style: "currency", currency: "GBP", minimumFractionDigits: 2, maximumFractionDigits: 2
  });
  const GBP_WHOLE = new Intl.NumberFormat("en-GB", {
    style: "currency", currency: "GBP", minimumFractionDigits: 0, maximumFractionDigits: 0
  });

  /** Integer pence to "£1,234.56". Never parses a float from a string. */
  function money(pence, opts) {
    if (pence === null || pence === undefined || pence === "") return "—";
    const n = Number(pence) / 100;
    if (!Number.isFinite(n)) return "—";
    return (opts && opts.whole) ? GBP_WHOLE.format(n) : GBP.format(n);
  }

  /** Compact money for a chart axis: £1.2k, £450. */
  function moneyShort(pence) {
    const n = Math.abs(Number(pence) || 0) / 100;
    const sign = Number(pence) < 0 ? "-" : "";
    if (n >= 1000000) return `${sign}£${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1)}m`;
    if (n >= 1000) return `${sign}£${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
    return `${sign}£${Math.round(n)}`;
  }

  const MONTHS = ["January", "February", "March", "April", "May", "June",
                  "July", "August", "September", "October", "November", "December"];

  /** 'YYYY-MM-DD' to '17 March 2026', without going through Date parsing. */
  function date(value) {
    if (!value) return "—";
    const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return esc(value);
    return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  }

  /** The same, shorter: '17 Mar 2026'. */
  function dateShort(value) {
    if (!value) return "—";
    const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return esc(value);
    return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1].slice(0, 3)} ${m[1]}`;
  }

  /** An ISO timestamp as local date and time, which is what a person wants. */
  function dateTime(value) {
    if (!value) return "—";
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return esc(value);
    return d.toLocaleString("en-GB", {
      day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit"
    });
  }

  /** "3 days ago", "in 5 days", "today" — relative to now, in whole days. */
  function relativeDays(value) {
    if (!value) return "";
    const target = Date.parse(`${String(value).slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(target)) return "";
    const today = new Date();
    const now = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    const days = Math.round((target - now) / 86400000);
    if (days === 0) return "today";
    if (days === 1) return "tomorrow";
    if (days === -1) return "yesterday";
    if (days > 0) return `in ${days} days`;
    return `${Math.abs(days)} days ago`;
  }

  const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;

  // ───────────────────────────── status chrome ─────────────────────────────

  // Which badge each status wears. Grouped by what the reader needs to do
  // about it rather than by where it sits in the workflow.
  const TONES = {
    DRAFT: "vp-draft",
    SUBMITTED: "vp-pending",
    UNDER_REVIEW: "vp-pending",
    INFORMATION_REQUIRED: "vp-action",
    APPROVED: "vp-approved",
    PARTIALLY_PAID: "vp-approved",
    PAID: "vp-paid",
    REJECTED: "vp-refused",
    CANCELLED: "vp-refused"
  };

  function badge(status, label) {
    return `<span class="badge badge--${TONES[status] || "vp-draft"}">${esc(label || status)}</span>`;
  }

  function dueLabel(indicator, dueDate) {
    if (!dueDate) return "";
    if (indicator === "OVERDUE") {
      return `<span class="vp-due vp-due--overdue">Overdue — was due ${dateShort(dueDate)}</span>`;
    }
    if (indicator === "DUE_SOON") {
      return `<span class="vp-due vp-due--soon">Due ${relativeDays(dueDate)}</span>`;
    }
    return `<span class="vp-due">Due ${dateShort(dueDate)}</span>`;
  }

  // ───────────────────────────── forms ─────────────────────────────

  /** Clear every error shown on a form. */
  function clearErrors(form) {
    form.querySelectorAll(".field.invalid").forEach((f) => f.classList.remove("invalid"));
  }

  /**
   * Show the server's per-field messages against the right inputs, and return
   * the first field that didn't have one so a caller can still say something.
   */
  function showErrors(form, fields) {
    clearErrors(form);
    let first = null;
    let unplaced = [];
    Object.keys(fields || {}).forEach((name) => {
      const wrap = form.querySelector(`[data-field="${name}"]`) ||
                   (form.querySelector(`#${CSS.escape(name)}`) || {}).closest?.(".field");
      if (!wrap) {
        unplaced.push(fields[name]);
        return;
      }
      wrap.classList.add("invalid");
      const msg = wrap.querySelector(".field-error");
      if (msg) msg.textContent = fields[name];
      if (!first) first = wrap;
    });
    if (first) {
      first.scrollIntoView({ behavior: "smooth", block: "center" });
      const input = first.querySelector("input, select, textarea, button");
      if (input) setTimeout(() => input.focus({ preventScroll: true }), 220);
    }
    return unplaced;
  }

  /** The alert box pattern the rest of the repo uses. */
  function alertBox(el, message, kind) {
    if (!el) return;
    if (!message) {
      el.innerHTML = "";
      return;
    }
    el.innerHTML = `<div class="alert alert--${kind || "error"}">${esc(message)}</div>`;
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  /** A button that says what it's doing while it does it. */
  function busy(button, isBusy, busyText) {
    if (!button) return;
    if (isBusy) {
      button.dataset.was = button.textContent;
      button.disabled = true;
      if (busyText) button.textContent = busyText;
    } else {
      button.disabled = false;
      if (button.dataset.was) button.textContent = button.dataset.was;
      delete button.dataset.was;
    }
  }

  // ───────────────────────────── toast ─────────────────────────────

  let toastEl = null;
  let toastTimer = null;

  function toast(message, isError) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "toast";
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("aria-live", "polite");
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.classList.toggle("err", !!isError);
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), isError ? 5200 : 3200);
  }

  // ───────────────────────────── small utilities ─────────────────────────────

  function debounce(fn, ms) {
    let t;
    return function debounced(...args) {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, args), ms || 220);
    };
  }

  /** Read the page's query string as a plain object. */
  const query = () => Object.fromEntries(new URLSearchParams(location.search));

  /**
   * Put the current view in the address bar without reloading, so a filtered
   * dashboard can be bookmarked or pasted into an email.
   */
  function setQuery(values, { replace = true } = {}) {
    const params = new URLSearchParams();
    Object.keys(values).forEach((k) => {
      if (values[k] !== "" && values[k] !== null && values[k] !== undefined) params.set(k, values[k]);
    });
    const url = `${location.pathname}${params.toString() ? `?${params}` : ""}`;
    history[replace ? "replaceState" : "pushState"](values, "", url);
  }

  /** Copy to the clipboard, falling back to selecting the text. */
  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied.");
      return true;
    } catch {
      toast("Please copy the link manually.", true);
      return false;
    }
  }

  /** Enhance every select and date input inside a container, if KUI is loaded. */
  function enhance(root) {
    if (!window.KUI) return;
    (root || document).querySelectorAll("select:not([data-plain])").forEach((el) => {
      try { window.KUI.enhanceSelect(el); } catch { /* a select that can't be enhanced still works */ }
    });
    (root || document).querySelectorAll('input[type="date"]:not([data-plain])').forEach((el) => {
      try { window.KUI.enhanceDate(el); } catch { /* ditto */ }
    });
  }

  /** Options for a <select>, with the current value marked. */
  function options(list, selected, { valueKey = "id", labelKey = "name", placeholder } = {}) {
    const head = placeholder ? `<option value="">${esc(placeholder)}</option>` : "";
    return head + list.map((item) => {
      const value = typeof item === "string" ? item : item[valueKey];
      const label = typeof item === "string" ? item : item[labelKey];
      return `<option value="${escAttr(value)}"${value === selected ? " selected" : ""}>${esc(label)}</option>`;
    }).join("");
  }

  /** The same from a { KEY: "Label" } map, which is how the API sends enums. */
  function optionsFromMap(map, selected, placeholder) {
    const head = placeholder ? `<option value="">${esc(placeholder)}</option>` : "";
    return head + Object.keys(map).map((key) =>
      `<option value="${escAttr(key)}"${key === selected ? " selected" : ""}>${esc(map[key])}</option>`
    ).join("");
  }

  /** Bytes as "1.4 MB", for a file list. */
  function fileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} bytes`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  const ICONS = {
    file: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    download: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>',
    up: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" x2="12" y1="19" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>',
    down: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" x2="12" y1="5" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>',
    flag: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/></svg>'
  };

  window.VP = {
    esc, escAttr, api, download,
    money, moneyShort, date, dateShort, dateTime, relativeDays, plural,
    badge, dueLabel, TONES,
    clearErrors, showErrors, alertBox, busy, toast,
    debounce, query, setQuery, copy, enhance, options, optionsFromMap, fileSize,
    ICONS, MONTHS
  };
})();
