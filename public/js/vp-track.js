"use strict";
/*
 * The tracking page: what a requestor sees at their private link.
 *
 * The token comes out of the path, never out of a query string — a query
 * string ends up in logs, in analytics and in shared URLs far more readily.
 * The page is marked noindex and no-referrer in its head for the same reason.
 *
 * It shows the requestor their own view of the request: the statuses and
 * reasons that concern them, the documents they or the finance team attached,
 * and nothing marked internal.
 */
(function () {
  const {
    esc, escAttr, api, money, date, dateShort, dateTime, dueLabel,
    showErrors, clearErrors, alertBox, busy, toast, fileSize, ICONS, copy
  } = window.VP;

  const $ = (id) => document.getElementById(id);

  // /venue-payments/track/<43-char token>
  const token = (location.pathname.match(/\/venue-payments\/track\/([A-Za-z0-9_-]{43})/) || [])[1];
  let state = null;
  let replyDocs = [];

  async function load() {
    if (!token) {
      $("loading").classList.add("hide");
      alertBox($("alert"),
        "That link doesn't look complete. Please use the link from your email, or ask for it again.");
      return;
    }
    try {
      state = await api(`/api/vp/track/${token}`);
    } catch (err) {
      $("loading").classList.add("hide");
      alertBox($("alert"), err.message);
      return;
    }
    render();
  }

  // ───────────────────────────── rendering ─────────────────────────────

  function render() {
    const r = state.request;
    $("loading").classList.add("hide");
    $("body").classList.remove("hide");

    document.title = r.reference
      ? `${r.reference} — venue payment request`
      : "Your venue payment request — Kharis Church";
    $("head-title").textContent = r.reference || "Your draft request";
    $("head-sub").textContent = r.venueName
      ? `${r.venueName}${r.eventName ? ` · ${r.eventName}` : ""}`
      : "Not finished yet";

    renderStatus(r);
    renderMoney(r);
    renderDetail(r);
    renderDocs();
    renderTimeline();

    $("respond-card").classList.toggle("hide", !state.can.respond);
    if (state.can.respond) {
      const ask = [...state.timeline].reverse().find((e) => e.kind === "INFO_REQUEST");
      $("respond-ask").textContent = ask
        ? ask.body
        : "The finance team has asked for more information. Please reply below.";
    }
    $("cancel-card").classList.toggle("hide", !state.can.cancel);

    $("my-link").textContent = state.trackUrl;
    $("copy-link").onclick = () => copy(state.trackUrl);
  }

  // What each status means to the person who asked, in their words not ours.
  //
  // Two teams handle this: the venues team check the booking is real, then
  // pass it to the church office to pay. The requestor is told which of them
  // has it, because "approved" on its own doesn't answer the only question
  // they actually have — who do I chase, and for what?
  const EXPLAIN = {
    DRAFT: "You haven't sent this yet. Nobody has seen it.",
    SUBMITTED: "The venues team have it and will check it against the booking shortly.",
    UNDER_REVIEW: "The venues team are going through it now.",
    INFORMATION_REQUIRED: "We need something from you before we can go further.",
    APPROVED: "The venues team have approved it. It goes to the church office next, to be paid.",
    PARTIALLY_PAID: "Part of this has been paid. The rest is still to come.",
    PAID: "Paid in full. Nothing further is needed from you.",
    REJECTED: "This one wasn't approved. The reason is below.",
    CANCELLED: "This request was withdrawn and won't be paid."
  };

  /** Once it is with the office, that is the more useful thing to say. */
  function explain(r) {
    if (r.stage === "OFFICE" && r.status === "APPROVED") {
      return "The venues team have approved it and passed it to the church office to pay.";
    }
    if (r.stage === "OFFICE" && r.status === "PARTIALLY_PAID") {
      return "Part of this has been paid by the church office. The rest is still to come.";
    }
    return EXPLAIN[r.status] || "";
  }

  function renderStatus(r) {
    $("status-title").textContent = r.statusLabel;
    $("status-sub").textContent = explain(r);
    // No status badge here: the heading above already says "Partially Paid" in
    // words, and a chip repeating it is noise on a 390px screen. What the
    // heading cannot say is whether the date has passed, so that is what goes
    // in its place.
    $("status-badge").innerHTML = r.dueDate ? dueLabel(r.dueIndicator, r.dueDate) : "";

    // A reason is never buried: if something was refused or withdrawn, the
    // explanation is the first thing on the page.
    const reason = r.status === "REJECTED" ? r.rejectionReason
                 : r.status === "CANCELLED" ? r.cancellationReason
                 : "";
    $("status-note").innerHTML = reason
      ? `<div class="notice notice--warn"><span class="notice-ic" aria-hidden="true">⚠️</span>
           <div><strong>Why:</strong> ${esc(reason)}</div></div>`
      : "";
  }

  function renderMoney(r) {
    const cells = [
      { k: "Invoice total", v: money(r.invoiceTotalPence) },
      { k: "You asked for", v: money(r.requestedPence) }
    ];
    if (r.approvedPence !== null) cells.push({ k: "Approved", v: money(r.approvedPence) });
    if (r.paidPence > 0) cells.push({ k: "Paid", v: money(r.paidPence), cls: "vp-money-cell--paid" });
    if (r.outstandingPence !== null && r.outstandingPence > 0) {
      cells.push({ k: "Still to pay", v: money(r.outstandingPence), cls: "vp-money-cell--owing" });
    }

    $("money").innerHTML = cells.map((c) =>
      `<div class="vp-money-cell ${c.cls || ""}"><div class="k">${esc(c.k)}</div><div class="v">${c.v}</div></div>`
    ).join("");

    // How much of the approval has actually gone out.
    if (r.approvedPence && r.approvedPence > 0) {
      const pct = Math.min(100, Math.round((r.paidPence / r.approvedPence) * 100));
      $("progress").innerHTML = `
        <div class="vp-progress" role="img" aria-label="${pct}% of the approved amount has been paid">
          <i style="width:${pct}%"></i>
        </div>
        <p class="hint mt" style="margin:6px 0 0;">${money(r.paidPence)} of ${money(r.approvedPence)} paid.</p>`;
    } else {
      $("progress").innerHTML = "";
    }
  }

  function renderDetail(r) {
    const rows = [
      ["Venue", r.venueName],
      ["Event", r.eventName],
      ["What for", r.purposeLabel],
      ["Booked", r.bookingStartDate
        ? (r.bookingEndDate && r.bookingEndDate !== r.bookingStartDate
            ? `${date(r.bookingStartDate)} to ${date(r.bookingEndDate)}`
            : date(r.bookingStartDate))
        : ""],
      ["How often", r.frequencyLabel],
      ["Invoice number", r.invoiceNumber],
      ["Invoice date", r.invoiceDate ? date(r.invoiceDate) : ""],
      ["Payment due", r.dueDate ? date(r.dueDate) : ""],
      ["Kind of payment", r.paymentTypeLabel],
      ["Branch", r.branchName],
      ["Department", r.departmentName],
      ["Sent", r.submittedAt ? dateTime(r.submittedAt) : "Not sent yet"],
      ["Approved", r.approvedAt ? `${dateTime(r.approvedAt)} by ${r.approvedBy || "the finance team"}` : ""]
    ].filter(([, v]) => v);

    $("detail").innerHTML = rows.map(([k, v]) =>
      `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`
    ).join("");
  }

  function renderDocs() {
    const docs = state.documents || [];
    $("docs-card").classList.toggle("hide", !docs.length);
    $("docs").innerHTML = docs.map((d) => `
      <li class="vp-doc${d.scanStatus === "QUARANTINE" ? " vp-doc--quarantine" : ""}">
        <span class="vp-doc-ic" aria-hidden="true">${ICONS.file}</span>
        <div class="vp-doc-main">
          <div class="vp-doc-name">${esc(d.name)}</div>
          <div class="vp-doc-meta">${esc(d.kindLabel)} · ${esc(fileSize(d.sizeBytes))} · ${dateShort(d.createdAt)}${
            d.scanStatus === "QUARANTINE" ? " · held for a check" : ""
          }</div>
        </div>
        <div class="vp-doc-acts">${
          d.scanStatus === "QUARANTINE"
            ? ""
            : `<a class="btn btn--ghost btn--sm" href="${escAttr(d.url)}" target="_blank" rel="noopener noreferrer">View</a>`
        }</div>
      </li>`).join("");
  }

  // Which timeline entries a requestor should see, and how to describe them.
  // Internal notes never reach this page: the API doesn't send them.
  function renderTimeline() {
    const entries = (state.timeline || []).filter((e) => e.visibility !== "INTERNAL");
    if (!entries.length) {
      $("timeline").innerHTML = `<li class="empty">Nothing has happened yet.</li>`;
      return;
    }
    $("timeline").innerHTML = entries.map((e) => {
      const kind = e.type === "PAYMENT" ? "payment"
                 : (e.toStatus === "REJECTED" || e.toStatus === "CANCELLED") ? "refused"
                 : e.type === "COMMENT" ? "note" : "step";
      return `
        <li class="vp-tl-item" data-kind="${kind}">
          <div class="vp-tl-when">${dateTime(e.at)}</div>
          <div class="vp-tl-what">${esc(e.summary)}</div>
          ${e.body ? `<div class="vp-tl-body">${esc(e.body)}</div>` : ""}
        </li>`;
    }).join("");
  }

  // ───────────────────────────── replying ─────────────────────────────

  async function uploadReply(file) {
    const body = new FormData();
    body.append("file", file);
    body.append("kind", "SUPPORTING");
    try {
      const result = await api(`/api/vp/track/${token}/uploads`, { method: "POST", body });
      return result.document;
    } catch (err) {
      toast(err.message, true);
      return null;
    }
  }

  function renderReplyDocs() {
    $("respond-list").innerHTML = replyDocs.map((d) => `
      <li class="vp-doc">
        <span class="vp-doc-ic" aria-hidden="true">${ICONS.file}</span>
        <div class="vp-doc-main">
          <div class="vp-doc-name">${esc(d.name)}</div>
          <div class="vp-doc-meta">${esc(fileSize(d.sizeBytes))} — attached</div>
        </div>
      </li>`).join("");
  }

  function wireReplyDrop() {
    const zone = $("respond-drop");
    const input = $("respond-file");
    zone.addEventListener("click", () => input.click());
    zone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        input.click();
      }
    });
    ["dragenter", "dragover"].forEach((t) => zone.addEventListener(t, (e) => {
      e.preventDefault();
      zone.classList.add("over");
    }));
    ["dragleave", "drop"].forEach((t) => zone.addEventListener(t, () => zone.classList.remove("over")));
    zone.addEventListener("drop", async (e) => {
      e.preventDefault();
      await addFiles([...(e.dataTransfer.files || [])]);
    });
    input.addEventListener("change", async () => {
      await addFiles([...input.files]);
      input.value = "";
    });
  }

  async function addFiles(files) {
    for (const file of files) {
      const doc = await uploadReply(file);
      if (doc) replyDocs.push(doc);
    }
    renderReplyDocs();
  }

  async function sendReply(event) {
    event.preventDefault();
    const form = $("respond-form");
    clearErrors(form);
    alertBox($("respond-alert"), "");
    busy($("respond-btn"), true, "Sending…");
    try {
      // The files are already attached: the upload route fixed them to this
      // request as each one finished, so a dropped connection mid-reply can't
      // lose them.
      const result = await api(`/api/vp/track/${token}/respond`, {
        method: "POST", body: { message: $("respond-message").value }
      });
      state = result;
      replyDocs = [];
      $("respond-message").value = "";
      renderReplyDocs();
      render();
      toast("Thank you — the finance team has your reply.");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      if (err.fields) showErrors(form, err.fields);
      else alertBox($("respond-alert"), err.message);
    } finally {
      busy($("respond-btn"), false);
    }
  }

  async function withdraw(event) {
    event.preventDefault();
    const form = $("cancel-form");
    clearErrors(form);
    alertBox($("cancel-alert"), "");
    // A deliberate confirm: withdrawing cannot be undone, and the requestor
    // may have clicked the wrong card on a phone.
    if (!window.confirm("Withdraw this request? This can't be undone.")) return;

    busy($("cancel-btn"), true, "Withdrawing…");
    try {
      const result = await api(`/api/vp/track/${token}/cancel`, {
        method: "POST", body: { reason: $("cancel-reason").value }
      });
      state = result;
      render();
      toast("Your request has been withdrawn.");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      if (err.fields) showErrors(form, err.fields);
      else alertBox($("cancel-alert"), err.message);
    } finally {
      busy($("cancel-btn"), false);
    }
  }

  $("respond-form").addEventListener("submit", sendReply);
  $("cancel-form").addEventListener("submit", withdraw);
  wireReplyDrop();
  load();
})();
