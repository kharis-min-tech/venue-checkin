"use strict";
/*
 * The public request form.
 *
 * Three things here are worth knowing about:
 *
 * 1. The draft exists on the server from the moment the page loads, and the
 *    form saves into it as the requestor types. Somebody filling this in on a
 *    phone, on a bus, with an invoice photo to find, should not lose their
 *    work — and the tracking link they'll be given already works, so a
 *    half-finished form can be come back to.
 *
 * 2. Uploads happen immediately, not on submit, and are owned by a form key
 *    rather than by the request. The server will only attach a document to a
 *    request if the same form key uploaded it.
 *
 * 3. The browser validates for speed. The server validates for real, and its
 *    per-field messages are what actually get shown.
 */
(function () {
  const {
    esc, escAttr, api, money, date, badge, showErrors, clearErrors, alertBox, busy,
    toast, debounce, enhance, options, optionsFromMap, fileSize, ICONS
  } = window.VP;

  const form = document.getElementById("request-form");
  const formView = document.getElementById("form-view");
  const doneView = document.getElementById("done-view");

  let config = null;
  let draft = null;              // { id, token, formKey, trackUrl }
  let invoiceDoc = null;         // the one invoice document
  let supportDocs = [];          // any number of supporting documents
  let venue = null;              // the chosen venue
  let confirmedDuplicate = false;

  const $ = (id) => document.getElementById(id);
  const val = (id) => ($(id) ? $(id).value.trim() : "");

  // ───────────────────────────── start up ─────────────────────────────

  async function start() {
    try {
      config = await api("/api/vp/config");
    } catch (err) {
      alertBox($("form-alert"), `${err.message} Please reload the page.`);
      return;
    }

    $("branchId").innerHTML = options(config.branches, "", { placeholder: "Choose your branch" });
    $("departmentId").innerHTML = options(config.departments, "", { placeholder: "Choose your department" });
    $("purpose").innerHTML = optionsFromMap(config.purposes, "", "Choose one");
    $("frequency").innerHTML = optionsFromMap(config.frequencies, "", "Choose one");
    $("paymentType").innerHTML = optionsFromMap(config.paymentTypes, "", "Choose one");
    $("nv-country").innerHTML = options(config.countries, "GB", { valueKey: "code", labelKey: "name" });
    $("declaration-text").textContent = config.declaration;
    $("upload-hint").textContent =
      `${config.allowedFiles} Up to ${config.maxUploadMb} MB. We check the file itself, not just its name.`;

    enhance(form);

    // The draft is created up front, so every keystroke after this has
    // somewhere to go.
    try {
      draft = await api("/api/vp/draft", { method: "POST" });
    } catch {
      // Not fatal: the form still works, it just won't save as you go.
      $("save-state").textContent = "We couldn't start saving your answers. The form still works.";
    }

    wire();
  }

  // ───────────────────────────── saving as you type ─────────────────────────────

  function draftPayload() {
    return {
      firstName: val("firstName"), lastName: val("lastName"), email: val("email"), phone: val("phone"),
      branchId: val("branchId"), departmentId: val("departmentId"), venueId: val("venueId"),
      purpose: val("purpose"), purposeOther: val("purposeOther"), eventName: val("eventName"),
      bookingStartDate: val("bookingStartDate"), bookingEndDate: val("bookingEndDate"),
      frequency: val("frequency"), frequencyOther: val("frequencyOther"),
      additionalInfo: val("additionalInfo"),
      invoiceNumber: val("invoiceNumber"), invoiceDate: val("invoiceDate"), dueDate: val("dueDate"),
      invoiceTotal: val("invoiceTotal"), amountRequested: val("amountRequested"),
      paymentType: val("paymentType"), paymentInstructions: val("paymentInstructions"),
      additionalComments: val("additionalComments")
    };
  }

  const save = debounce(async () => {
    if (!draft) return;
    try {
      const result = await api(`/api/vp/draft/${draft.token}`, { method: "PUT", body: draftPayload() });
      if (result && result.submitted) {
        // The request went in on another tab or an earlier attempt.
        $("save-state").textContent = `Already sent as ${result.reference}.`;
        return;
      }
      $("save-state").textContent = "Saved.";
    } catch {
      $("save-state").textContent = "Not saved — check your connection.";
    }
  }, 900);

  // ───────────────────────────── the amount summary ─────────────────────────────

  const toPence = (text) => {
    const cleaned = String(text || "").replace(/[£,\s]/g, "");
    if (!/^\d*\.?\d{0,2}$/.test(cleaned) || cleaned === "") return null;
    return Math.round(Number(cleaned) * 100);
  };

  function refreshAmounts() {
    const total = toPence(val("invoiceTotal"));
    const asked = toPence(val("amountRequested"));
    const box = $("amount-summary");
    if (total === null || asked === null) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    if (asked > total) {
      box.innerHTML = `<strong>That's more than the invoice</strong>
        <span class="vp-total-sum" style="color:var(--danger-700)">
          You're asking for ${money(asked)} against an invoice of ${money(total)}.
        </span>`;
      return;
    }
    const left = total - asked;
    box.innerHTML = `<strong>${money(asked)}</strong>
      <span class="req-total-sum">of ${money(total)}${left > 0 ? ` — ${money(left)} would still be outstanding` : " — the whole invoice"}</span>`;
  }

  // ───────────────────────────── the venue picker ─────────────────────────────

  const searchVenues = debounce(async () => {
    const q = val("venue-search");
    const list = $("venue-list");
    if (q.length < 2) {
      list.hidden = true;
      return;
    }
    let found = [];
    try {
      const result = await api(`/api/vp/venues/search?q=${encodeURIComponent(q)}`);
      found = result.venues || [];
    } catch {
      found = [];
    }

    const items = found.map((v) => `
      <li class="vp-combo-opt" role="option" data-id="${escAttr(v.id)}" tabindex="-1">
        <div class="vp-combo-name">${esc(v.name)}</div>
        <div class="vp-combo-sub">${esc([v.townCity, v.postcode].filter(Boolean).join(" · ")) || "No address recorded"}</div>
      </li>`).join("");

    list.innerHTML = `${items}
      <li class="vp-combo-opt vp-combo-opt--add" role="option" data-add="1" tabindex="-1">
        ${found.length ? "None of these — add a new venue" : `Add "${esc(q)}" as a new venue`}
      </li>`;
    list.hidden = false;
    $("venue-search").setAttribute("aria-expanded", "true");
  }, 240);

  function chooseVenue(v) {
    venue = v;
    $("venueId").value = v.id;
    $("venue-search").value = v.name;
    $("venue-list").hidden = true;
    $("venue-search").setAttribute("aria-expanded", "false");
    $("venue-new").classList.add("hide");
    const chosen = $("venue-chosen");
    chosen.classList.remove("hide");
    chosen.innerHTML = `<strong>${esc(v.name)}</strong><br>${
      esc([v.addressLine1, v.townCity, v.postcode].filter(Boolean).join(", ")) || "No address recorded"
    }`;
    save();
  }

  async function addVenue() {
    const body = {
      name: val("nv-name"),
      addressLine1: val("nv-address1"),
      townCity: val("nv-town"),
      postcode: val("nv-postcode"),
      countryCode: val("nv-country"),
      contactEmail: val("nv-email"),
      confirmNew: $("nv-save").dataset.confirm === "1"
    };
    const panel = $("venue-new");
    clearErrors(panel);
    alertBox($("venue-alert"), "");
    busy($("nv-save"), true, "Checking…");

    try {
      const result = await api("/api/vp/venues", { method: "POST", body });
      $("venue-dupes").innerHTML = "";
      delete $("nv-save").dataset.confirm;
      chooseVenue(result.venue);
      toast(result.existing ? "That venue was already on the register." : "Venue added.");
    } catch (err) {
      if (err.status === 409 && err.data && err.data.duplicates) {
        // Not a failure: show the close matches and let the requestor pick.
        $("venue-dupes").innerHTML = `
          <div class="notice notice--warn mt">
            <span class="notice-ic" aria-hidden="true">⚠️</span>
            <div>
              <strong>We may already have this venue.</strong>
              Pick the right one, or confirm yours is a different place.
            </div>
          </div>
          <ul class="vp-docs">${err.data.duplicates.map((d) => `
            <li class="vp-doc">
              <div class="vp-doc-main">
                <div class="vp-doc-name">${esc(d.name)}</div>
                <div class="vp-doc-meta">${esc([d.townCity, d.postcode].filter(Boolean).join(" · "))}${
                  d.score ? ` · ${Math.round(d.score * 100)}% match` : ""
                }</div>
              </div>
              <div class="vp-doc-acts">
                <button type="button" class="btn btn--ghost btn--sm" data-pick="${escAttr(d.id)}">Use this one</button>
              </div>
            </li>`).join("")}
          </ul>
          <button type="button" class="btn btn--ghost btn--sm mt" id="nv-force">
            No — mine is a different place
          </button>`;

        $("venue-dupes").querySelectorAll("[data-pick]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const match = err.data.duplicates.find((d) => d.id === btn.dataset.pick);
            if (match) chooseVenue(match);
          });
        });
        $("nv-force").addEventListener("click", () => {
          $("nv-save").dataset.confirm = "1";
          $("venue-dupes").innerHTML = "";
          addVenue();
        });
      } else if (err.fields) {
        showErrors(panel, err.fields);
      } else {
        alertBox($("venue-alert"), err.message);
      }
    } finally {
      busy($("nv-save"), false);
    }
  }

  // ───────────────────────────── uploads ─────────────────────────────

  function docRow(doc, { removable }) {
    const warn = doc.scanStatus === "QUARANTINE";
    return `
      <li class="vp-doc${warn ? " vp-doc--quarantine" : ""}" data-doc="${escAttr(doc.id)}">
        <span class="vp-doc-ic" aria-hidden="true">${ICONS.file}</span>
        <div class="vp-doc-main">
          <div class="vp-doc-name">${esc(doc.name || "File")}</div>
          <div class="vp-doc-meta">${esc(fileSize(doc.sizeBytes))}${
            warn ? " · held for a check by the finance team" : ""
          }</div>
        </div>
        ${removable ? `<div class="vp-doc-acts">
          <button type="button" class="btn btn--danger btn--sm" data-remove="${escAttr(doc.id)}">Remove</button>
        </div>` : ""}
      </li>`;
  }

  function renderDocs() {
    $("invoice-list").innerHTML = invoiceDoc ? docRow(invoiceDoc, { removable: true }) : "";
    $("support-list").innerHTML = supportDocs.map((d) => docRow(d, { removable: true })).join("");

    document.querySelectorAll("[data-remove]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.remove;
        try {
          await api(`/api/vp/uploads/${id}`, { method: "DELETE", body: { ownerKey: draft.formKey } });
        } catch { /* it may already be gone; the list is what matters */ }
        if (invoiceDoc && invoiceDoc.id === id) invoiceDoc = null;
        supportDocs = supportDocs.filter((d) => d.id !== id);
        renderDocs();
        save();
      });
    });
  }

  async function upload(file, kind) {
    if (!draft) {
      toast("Please reload the page before uploading.", true);
      return null;
    }
    const maxBytes = (config.maxUploadMb || 20) * 1024 * 1024;
    if (file.size > maxBytes) {
      toast(`That file is ${fileSize(file.size)}. The limit is ${config.maxUploadMb} MB.`, true);
      return null;
    }

    const body = new FormData();
    body.append("file", file);
    body.append("kind", kind);
    body.append("ownerKey", draft.formKey);

    const zone = kind === "INVOICE" ? $("invoice-drop") : $("support-drop");
    zone.classList.add("vp-busy");
    zone.querySelector(".vp-drop-title").textContent = `Checking ${file.name}…`;
    try {
      const result = await api("/api/vp/uploads", { method: "POST", body });
      return result.document;
    } catch (err) {
      toast(err.message, true);
      return null;
    } finally {
      zone.classList.remove("vp-busy");
      zone.querySelector(".vp-drop-title").textContent =
        kind === "INVOICE" ? "Choose the invoice file" : "Add a supporting document";
    }
  }

  function wireDrop(zoneId, inputId, kind) {
    const zone = $(zoneId);
    const input = $(inputId);

    zone.addEventListener("click", () => input.click());
    zone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        input.click();
      }
    });
    ["dragenter", "dragover"].forEach((type) =>
      zone.addEventListener(type, (e) => {
        e.preventDefault();
        zone.classList.add("over");
      })
    );
    ["dragleave", "drop"].forEach((type) =>
      zone.addEventListener(type, () => zone.classList.remove("over"))
    );
    zone.addEventListener("drop", async (e) => {
      e.preventDefault();
      await handleFiles([...(e.dataTransfer.files || [])], kind);
    });
    input.addEventListener("change", async () => {
      await handleFiles([...input.files], kind);
      input.value = "";
    });
  }

  async function handleFiles(files, kind) {
    for (const file of files) {
      const doc = await upload(file, kind);
      if (!doc) continue;
      if (kind === "INVOICE") {
        invoiceDoc = doc;
        break;           // one invoice per request
      }
      supportDocs.push(doc);
    }
    renderDocs();
    save();
  }

  // ───────────────────────────── submitting ─────────────────────────────

  function submitPayload() {
    return {
      ...draftPayload(),
      id: draft ? draft.id : undefined,
      // The draft's tracking token. The server checks it against the id, so a
      // guessed id alone can't submit somebody else's half-finished form.
      token: draft ? draft.token : "",
      invoiceDocumentId: invoiceDoc ? invoiceDoc.id : "",
      supportingDocumentIds: supportDocs.map((d) => d.id),
      declaration: $("declaration").checked,
      ownerKey: draft ? draft.formKey : "",
      confirmDuplicate: confirmedDuplicate,
      website: val("website")    // the honeypot, sent as-is
    };
  }

  async function submit(event) {
    event.preventDefault();
    clearErrors(form);
    alertBox($("form-alert"), "");
    busy($("submit-btn"), true, "Sending…");

    try {
      const result = await api("/api/vp/requests", { method: "POST", body: submitPayload() });
      $("done-ref").textContent = result.reference;
      $("done-link").textContent = result.trackUrl;
      $("done-open").href = result.trackUrl;
      $("done-copy").addEventListener("click", () => window.VP.copy(result.trackUrl));
      formView.classList.add("hide");
      doneView.classList.remove("hide");
      window.scrollTo({ top: 0 });
    } catch (err) {
      if (err.status === 409 && err.data && err.data.duplicate) {
        // The server thinks this may already have been asked for. Show what it
        // found and let the requestor decide — they may know something the
        // check doesn't.
        $("duplicate-warning").innerHTML = `
          <div class="notice notice--warn">
            <span class="notice-ic" aria-hidden="true">⚠️</span>
            <div>
              <strong>This looks like a request we already have.</strong>
              <ul style="margin:8px 0 0;padding-left:18px;">
                ${(err.data.findings || []).map((f) => `<li>${esc(f.message)}</li>`).join("")}
              </ul>
              <p style="margin:10px 0 0;">
                If this really is a separate payment — a second instalment, say — send it anyway and
                tell the finance team why in the box above.
              </p>
            </div>
          </div>
          <button type="button" class="btn btn--ghost btn--block mt" id="dup-confirm">
            Yes, this is a different payment — send it
          </button>`;
        $("dup-confirm").addEventListener("click", () => {
          confirmedDuplicate = true;
          $("duplicate-warning").innerHTML = "";
          form.requestSubmit();
        });
        $("duplicate-warning").scrollIntoView({ behavior: "smooth", block: "center" });
      } else if (err.fields) {
        const unplaced = showErrors(form, err.fields);
        alertBox($("form-alert"), unplaced.length ? unplaced[0] : err.message);
      } else {
        alertBox($("form-alert"), err.message);
      }
    } finally {
      busy($("submit-btn"), false);
    }
  }

  // ───────────────────────────── wiring ─────────────────────────────

  function wire() {
    form.addEventListener("submit", submit);
    form.addEventListener("input", (e) => {
      if (e.target.id === "website") return;        // never echo the honeypot
      save();
      if (e.target.id === "invoiceTotal" || e.target.id === "amountRequested") refreshAmounts();
    });
    form.addEventListener("change", save);

    // "Other" reveals its own box, for purpose and for frequency.
    const toggleOther = (selectId, wrapId, inputId) => {
      const update = () => {
        const other = $(selectId).value === "OTHER";
        $(wrapId).classList.toggle("hide", !other);
        if (!other) $(inputId).value = "";
      };
      $(selectId).addEventListener("change", update);
      update();
    };
    toggleOther("purpose", "purpose-other-wrap", "purposeOther");
    toggleOther("frequency", "frequency-other-wrap", "frequencyOther");

    // A booking that starts after it ends is a typo, not a booking.
    $("bookingStartDate").addEventListener("change", () => {
      const start = val("bookingStartDate");
      if (start && (!val("bookingEndDate") || val("bookingEndDate") < start)) {
        $("bookingEndDate").value = start;
        enhance(form);
      }
    });

    // The venue combobox.
    const search = $("venue-search");
    search.addEventListener("input", () => {
      $("venueId").value = "";
      venue = null;
      $("venue-chosen").classList.add("hide");
      searchVenues();
    });
    search.addEventListener("keydown", (e) => {
      const list = $("venue-list");
      if (e.key === "Escape") {
        list.hidden = true;
        return;
      }
      if (e.key === "ArrowDown" && !list.hidden) {
        e.preventDefault();
        const first = list.querySelector(".vp-combo-opt");
        if (first) first.focus();
      }
    });
    $("venue-list").addEventListener("click", (e) => {
      const opt = e.target.closest(".vp-combo-opt");
      if (!opt) return;
      pickFromList(opt);
    });
    $("venue-list").addEventListener("keydown", (e) => {
      const opt = e.target.closest(".vp-combo-opt");
      if (!opt) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        pickFromList(opt);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        (opt.nextElementSibling || opt).focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        (opt.previousElementSibling || search).focus();
      } else if (e.key === "Escape") {
        $("venue-list").hidden = true;
        search.focus();
      }
    });
    document.addEventListener("mousedown", (e) => {
      if (!e.target.closest(".vp-combo")) $("venue-list").hidden = true;
    });

    $("nv-save").addEventListener("click", addVenue);
    $("nv-cancel").addEventListener("click", () => {
      $("venue-new").classList.add("hide");
      $("venue-dupes").innerHTML = "";
      alertBox($("venue-alert"), "");
    });

    // The postcode field is only required where a postcode means something.
    $("nv-country").addEventListener("change", () => {
      const country = config.countries.find((c) => c.code === val("nv-country"));
      const wrap = document.querySelector('[data-field="postcode"]');
      const label = wrap.querySelector("label");
      if (country && !country.postcode) {
        label.innerHTML = 'Postcode or ZIP <span class="muted">(optional)</span>';
      } else {
        label.textContent = "Postcode";
      }
    });

    wireDrop("invoice-drop", "invoice-file", "INVOICE");
    wireDrop("support-drop", "support-file", "SUPPORTING");
  }

  function pickFromList(opt) {
    if (opt.dataset.add) {
      $("venue-new").classList.remove("hide");
      $("venue-list").hidden = true;
      $("nv-name").value = val("venue-search");
      $("nv-name").focus();
      return;
    }
    api(`/api/vp/venues/search?q=${encodeURIComponent($("venue-search").value.trim())}`)
      .then((result) => {
        const match = (result.venues || []).find((v) => v.id === opt.dataset.id);
        if (match) chooseVenue(match);
      })
      .catch(() => toast("We couldn't select that venue. Please try again.", true));
  }

  start();
})();
