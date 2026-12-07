/**
 * Venue Payments email templates. Ported from the reference's
 * src/lib/notifications/templates.ts, restyled to match src/req-notify.js —
 * inline styles, the Kharis purple, and a plain-text alternative for every
 * message.
 *
 * Each template is { subject, html, text } over a payload stored as JSON in
 * vp_outbox, so the wording can change without re-queueing anything, and a
 * queued email never holds a stale rendering.
 *
 * Every email to a requestor carries their private tracking link, because
 * that link is the only way someone without an account can see their request.
 */
import { formatMoney } from "./money.js";
import { formatDate, formatDateTime } from "./dates.js";
import { REQUEST_STATUS_LABELS, PAYMENT_METHOD_LABELS } from "./labels.js";

const PURPLE = "#5d3fd3";
const INK = "#1a1c1c";
const SOFT = "#6b6b70";
const LINE = "#ececec";

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const money = (p) => (p === null || p === undefined ? "—" : formatMoney(p));

function row(label, value) {
  if (value === null || value === undefined || value === "" || value === "—") return "";
  return `<tr>
    <td style="padding:8px 12px;border-bottom:1px solid ${LINE};color:${SOFT};font-size:14px;width:40%;vertical-align:top">${esc(label)}</td>
    <td style="padding:8px 12px;border-bottom:1px solid ${LINE};color:${INK};font-size:14px;font-weight:600">${esc(value)}</td>
  </tr>`;
}

function button(href, label) {
  if (!href) return "";
  return `<p style="margin:24px 0 8px">
    <a href="${esc(href)}" style="display:inline-block;background:${PURPLE};color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;font-size:15px">${esc(label)}</a>
  </p>`;
}

function layout({ heading, lead, body = "", cta, footer }) {
  return `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f6f5fb">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f5fb;padding:24px 12px">
  <tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.08);font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
      <tr><td style="background:${PURPLE};padding:18px 24px;color:#fff;font-size:15px;font-weight:700;letter-spacing:.2px">Kharis Venue Payments</td></tr>
      <tr><td style="padding:24px">
        <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;color:${INK}">${esc(heading)}</h1>
        <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${INK}">${lead}</p>
        ${body}
        ${cta || ""}
        <p style="margin:24px 0 0;font-size:13px;line-height:1.6;color:${SOFT}">${footer || "This is an automated message from the Kharis Venue Payments system."}</p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

function table(rows) {
  const body = rows.filter(Boolean).join("");
  return body
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${LINE};border-radius:8px;border-collapse:separate;overflow:hidden;margin:4px 0 0">${body}</table>`
    : "";
}

/** The shared lines every requestor email ends with. */
const trackFooter = (p) =>
  `Follow your request at any time: ${p.trackUrl}\nKeep this link private — anyone with it can see this request.`;

const summaryLines = (p) =>
  [
    ["Reference", p.reference],
    ["Venue", p.venueName],
    ["Event", p.eventName],
    ["Invoice", p.invoiceNumber],
    ["Invoice total", money(p.invoiceTotalPence)],
    ["Amount requested", money(p.requestedPence)],
    ["Amount approved", money(p.approvedPence)],
    ["Paid so far", money(p.paidPence)],
    ["Payment due", p.dueDate ? formatDate(p.dueDate) : null],
    ["Status", REQUEST_STATUS_LABELS[p.status] || p.status]
  ].filter(([, v]) => v !== null && v !== undefined && v !== "" && v !== "—");

const htmlSummary = (p) => table(summaryLines(p).map(([k, v]) => row(k, v)));
const textSummary = (p) => summaryLines(p).map(([k, v]) => `${k}: ${v}`).join("\n");

export const TEMPLATES = {
  // ───────────────── to the requestor ─────────────────

  requestor_submitted: {
    subject: (p) => `We've received your payment request ${p.reference}`,
    html: (p) => layout({
      heading: `Thank you, ${esc(p.firstName)} — we've got it`,
      lead: `Your venue payment request has been received and is with the venues team, who check it against the booking. Its reference is <strong>${esc(p.reference)}</strong>.`,
      body: htmlSummary(p),
      cta: button(p.trackUrl, "Follow your request"),
      footer: `Use the button above to check progress, add information or upload a document at any time. <strong>Keep that link private</strong> — anyone with it can see this request.`
    }),
    text: (p) => `Thank you, ${p.firstName} — we've received your venue payment request.\n\n${textSummary(p)}\n\n${trackFooter(p)}\n`
  },

  requestor_under_review: {
    subject: (p) => `${p.reference} is now being reviewed`,
    html: (p) => layout({
      heading: "Your request is being reviewed",
      lead: `The venues team has started reviewing <strong>${esc(p.reference)}</strong>. We'll email you again when there's a decision.`,
      body: htmlSummary(p),
      cta: button(p.trackUrl, "Follow your request")
    }),
    text: (p) => `The venues team has started reviewing ${p.reference}.\n\n${textSummary(p)}\n\n${trackFooter(p)}\n`
  },

  requestor_info_required: {
    subject: (p) => `More information needed for ${p.reference}`,
    html: (p) => layout({
      heading: "We need a little more information",
      lead: `Before we can approve <strong>${esc(p.reference)}</strong>, the venues team has asked for the following:`,
      body: `<blockquote style="margin:0 0 4px;padding:12px 16px;background:#f3f1fd;border-left:3px solid ${PURPLE};border-radius:6px;font-size:15px;line-height:1.6;color:${INK}">${esc(p.message)}</blockquote>${htmlSummary(p)}`,
      cta: button(p.trackUrl, "Reply and upload documents"),
      footer: `Open the link above to reply or attach a document. Nothing will move forward until we hear from you.`
    }),
    text: (p) => `Before we can approve ${p.reference}, the venues team has asked for the following:\n\n  ${p.message}\n\n${textSummary(p)}\n\nReply or attach a document here: ${p.trackUrl}\n`
  },

  requestor_approved: {
    subject: (p) => `${p.reference} has been approved`,
    html: (p) => layout({
      heading: "Your request has been approved",
      lead: `<strong>${esc(p.reference)}</strong> has been approved for <strong>${esc(money(p.approvedPence))}</strong>${
        p.approvedPence !== p.requestedPence ? ` (you asked for ${esc(money(p.requestedPence))})` : ""
      }. We'll email you again once the payment has been made.`,
      body: htmlSummary(p),
      cta: button(p.trackUrl, "Follow your request")
    }),
    text: (p) => `${p.reference} has been approved for ${money(p.approvedPence)}.\n\n${textSummary(p)}\n\n${trackFooter(p)}\n`
  },

  requestor_rejected: {
    subject: (p) => `${p.reference} was not approved`,
    html: (p) => layout({
      heading: "Your request was not approved",
      lead: `The venues team wasn't able to approve <strong>${esc(p.reference)}</strong>. The reason given was:`,
      body: `<blockquote style="margin:0 0 4px;padding:12px 16px;background:#fff6f7;border-left:3px solid #e11d48;border-radius:6px;font-size:15px;line-height:1.6;color:${INK}">${esc(p.reason)}</blockquote>${htmlSummary(p)}`,
      cta: button(p.trackUrl, "View your request"),
      footer: `If you think this was a mistake, reply to this email and the venues team will take another look.`
    }),
    text: (p) => `${p.reference} was not approved.\n\nReason: ${p.reason}\n\n${textSummary(p)}\n\n${trackFooter(p)}\n`
  },

  requestor_cancelled: {
    subject: (p) => `${p.reference} has been cancelled`,
    html: (p) => layout({
      heading: "Your request has been cancelled",
      lead: `<strong>${esc(p.reference)}</strong> has been cancelled${p.by ? ` by ${esc(p.by)}` : ""}. The reason given was:`,
      body: `<blockquote style="margin:0 0 4px;padding:12px 16px;background:#fafafa;border-left:3px solid ${SOFT};border-radius:6px;font-size:15px;line-height:1.6;color:${INK}">${esc(p.reason)}</blockquote>${htmlSummary(p)}`,
      cta: button(p.trackUrl, "View your request")
    }),
    text: (p) => `${p.reference} has been cancelled.\n\nReason: ${p.reason}\n\n${textSummary(p)}\n\n${trackFooter(p)}\n`
  },

  requestor_payment_recorded: {
    subject: (p) => `A payment has been made for ${p.reference}`,
    html: (p) => layout({
      heading: "A payment has been made",
      lead: `The church office has paid <strong>${esc(money(p.amountPence))}</strong> against <strong>${esc(p.reference)}</strong>. ${
        p.outstandingPence > 0
          ? `That leaves <strong>${esc(money(p.outstandingPence))}</strong> still to pay.`
          : `That settles the approved amount in full.`
      }`,
      body: table([
        row("Paid on", formatDate(p.paymentDate)),
        row("Method", PAYMENT_METHOD_LABELS[p.method] || p.method),
        row("Transaction reference", p.transactionReference),
        ...summaryLines(p).map(([k, v]) => row(k, v))
      ]),
      cta: button(p.trackUrl, "Follow your request")
    }),
    text: (p) => `${money(p.amountPence)} has been paid against ${p.reference} on ${formatDate(p.paymentDate)}.\n${
      p.outstandingPence > 0 ? `Still to pay: ${money(p.outstandingPence)}\n` : "This settles the approved amount in full.\n"
    }\n${textSummary(p)}\n\n${trackFooter(p)}\n`
  },

  requestor_paid_in_full: {
    subject: (p) => `${p.reference} has been paid in full`,
    html: (p) => layout({
      heading: "Paid in full",
      lead: `<strong>${esc(p.reference)}</strong> has now been paid in full — <strong>${esc(money(p.paidPence))}</strong> in total. Thank you.`,
      body: htmlSummary(p),
      cta: button(p.trackUrl, "View your request")
    }),
    text: (p) => `${p.reference} has been paid in full — ${money(p.paidPence)} in total.\n\n${textSummary(p)}\n\n${trackFooter(p)}\n`
  },

  requestor_correction: {
    subject: (p) => `A payment on ${p.reference} has been corrected`,
    html: (p) => layout({
      heading: "A payment has been corrected",
      lead: `The church office has recorded a ${p.kind === "REVERSAL" ? "reversal" : "correction"} of <strong>${esc(money(Math.abs(p.amountPence)))}</strong> on <strong>${esc(p.reference)}</strong>. The original payment record is kept; this is recorded alongside it.`,
      body: `<blockquote style="margin:0 0 4px;padding:12px 16px;background:#fdf3c7;border-left:3px solid #f8b537;border-radius:6px;font-size:15px;line-height:1.6;color:${INK}">${esc(p.reason)}</blockquote>${htmlSummary(p)}`,
      cta: button(p.trackUrl, "View your request")
    }),
    text: (p) => `A ${p.kind === "REVERSAL" ? "reversal" : "correction"} of ${money(Math.abs(p.amountPence))} has been recorded on ${p.reference}.\n\nReason: ${p.reason}\n\n${textSummary(p)}\n\n${trackFooter(p)}\n`
  },

  requestor_links: {
    subject: () => `Your venue payment request links`,
    html: (p) => layout({
      heading: "Your request links",
      lead: p.requests.length === 1
        ? `Here is the private link to your venue payment request.`
        : `Here are the private links to your ${p.requests.length} venue payment requests.`,
      body: table(p.requests.map((r) =>
        `<tr><td colspan="2" style="padding:10px 12px;border-bottom:1px solid ${LINE};font-size:14px;color:${INK}">
          <strong>${esc(r.reference)}</strong> — ${esc(REQUEST_STATUS_LABELS[r.status] || r.status)}
          ${r.venueName ? `<span style="color:${SOFT}"> · ${esc(r.venueName)}</span>` : ""}
          <br><a href="${esc(r.trackUrl)}" style="color:${PURPLE};font-size:13px;word-break:break-all">${esc(r.trackUrl)}</a>
        </td></tr>`
      )),
      footer: `<strong>Keep these links private</strong> — anyone with one can see that request. If you didn't ask for this email, you can ignore it.`
    }),
    text: (p) => `Here ${p.requests.length === 1 ? "is the private link" : "are the private links"} to your venue payment request${p.requests.length === 1 ? "" : "s"}:\n\n${
      p.requests.map((r) => `${r.reference} — ${REQUEST_STATUS_LABELS[r.status] || r.status}\n${r.trackUrl}`).join("\n\n")
    }\n\nKeep these links private. If you didn't ask for this email, you can ignore it.\n`
  },

  // ───────────────── to the venues team ─────────────────

  // ── The handover: venues team → church office ─────────────────────────────

  /** To the church office: there is money to pay. */
  office_ready_for_payment: {
    subject: (p) => `Ready to pay: ${p.reference} — ${p.venueName} (${money(p.approvedPence)})`,
    html: (p) => layout({
      heading: `Ready to pay: ${esc(money(p.approvedPence))}`,
      lead: `The venues team have checked the booking for <strong>${esc(p.reference)}</strong> and approved <strong>${esc(money(p.approvedPence))}</strong>${
        p.dueDate ? `, due <strong>${esc(formatDate(p.dueDate))}</strong>` : ""
      }. It's with the church office now.`,
      body: table([
        ...summaryLines(p).map(([k, v]) => row(k, v)),
        row("Approved by the venues team", p.sentBy),
        row("Requested by", p.requestorName),
        row("Branch", p.branchName),
        row("Department", p.departmentName),
        p.note ? row("Note", p.note) : ""
      ]),
      cta: button(p.adminUrl, "Record the payment"),
      footer: `If something doesn't look right, send it back to the venues team from the same screen rather than paying it.`
    }),
    text: (p) => `Ready to pay: ${p.reference}\n\nThe venues team approved ${money(p.approvedPence)}${
      p.dueDate ? `, due ${formatDate(p.dueDate)}` : ""
    }.\nApproved by: ${p.sentBy}\n\n${textSummary(p)}${
      p.note ? `\nNote: ${p.note}\n` : ""
    }\nRecord the payment: ${p.adminUrl}\n`
  },

  /** To the requestor: who is holding it now, and who to chase. */
  requestor_sent_to_office: {
    subject: (p) => `${p.reference} is with the church office for payment`,
    html: (p) => layout({
      heading: "Your request is with the church office",
      lead: `The venues team have checked <strong>${esc(p.reference)}</strong> against the booking and approved <strong>${esc(money(p.approvedPence))}</strong>. It has gone to the church office to be paid${
        p.dueDate ? `, and is due <strong>${esc(formatDate(p.dueDate))}</strong>` : ""
      }. We'll email you again once the payment has been made.`,
      body: htmlSummary(p),
      cta: button(p.trackUrl, "Follow your request")
    }),
    text: (p) => `${p.reference} is with the church office for payment.\n\nThe venues team approved ${money(p.approvedPence)}${
      p.dueDate ? `, due ${formatDate(p.dueDate)}` : ""
    }. You'll hear from us again when it has been paid.\n\n${textSummary(p)}\n\n${trackFooter(p)}\n`
  },

  /** To the venues team: the office has sent one back, and why. */
  venues_returned: {
    subject: (p) => `Sent back by the church office: ${p.reference}`,
    html: (p) => layout({
      heading: "The church office sent this back",
      lead: `<strong>${esc(p.returnedBy)}</strong> at the church office has sent <strong>${esc(p.reference)}</strong> back to the venues team rather than paying it. The reason given was:`,
      body: `<blockquote style="margin:0 0 4px;padding:12px 16px;background:#fff6f7;border-left:3px solid #e11d48;border-radius:6px;font-size:15px;line-height:1.6;color:${INK}">${esc(p.reason)}</blockquote>${htmlSummary(p)}`,
      cta: button(p.adminUrl, "Open this request"),
      footer: `It is approved and waiting with the venues team. Nothing has been paid.`
    }),
    text: (p) => `${p.reference} was sent back by the church office.\n\nSent back by: ${p.returnedBy}\nReason: ${p.reason}\n\nNothing has been paid. ${textSummary(p)}\n\nOpen it: ${p.adminUrl}\n`
  },

  finance_new_request: {
    subject: (p) => `New venue payment request ${p.reference} — ${p.venueName}`,
    html: (p) => layout({
      heading: `New request: ${esc(money(p.requestedPence))}`,
      lead: `<strong>${esc(p.requestorName)}</strong>${p.branchName ? ` (${esc(p.branchName)})` : ""} has submitted a venue payment request.`,
      body: table([
        ...summaryLines(p).map(([k, v]) => row(k, v)),
        row("Submitted by", p.requestorName),
        row("Email", p.requestorEmail),
        row("Branch", p.branchName),
        row("Department", p.departmentName),
        p.duplicateCount
          ? row("⚠ Possible duplicate", `${p.duplicateCount} similar request${p.duplicateCount === 1 ? "" : "s"} found`)
          : ""
      ]),
      cta: button(p.adminUrl, "Review this request"),
      footer: `The review link opens the admin sign-in and goes straight to this request. It grants no access by itself.`
    }),
    text: (p) => `New venue payment request from ${p.requestorName}${p.branchName ? ` (${p.branchName})` : ""}.\n\n${textSummary(p)}\nEmail: ${p.requestorEmail}\n${
      p.duplicateCount ? `\nPossible duplicate: ${p.duplicateCount} similar request(s) found.\n` : ""
    }\nReview it: ${p.adminUrl}\n`
  },

  finance_duplicate_flagged: {
    subject: (p) => `Possible duplicate: ${p.reference}`,
    html: (p) => layout({
      heading: "This request looks like a duplicate",
      lead: `<strong>${esc(p.reference)}</strong> was submitted by ${esc(p.requestorName)} and matches ${p.findings.length} earlier request${p.findings.length === 1 ? "" : "s"}. It won't be approved until someone confirms it isn't a duplicate.`,
      body: table(p.findings.map((f) =>
        `<tr><td colspan="2" style="padding:10px 12px;border-bottom:1px solid ${LINE};font-size:14px;color:${INK}">
          <strong>${esc(f.reference || "—")}</strong> — ${esc(f.message)}
        </td></tr>`
      )),
      cta: button(p.adminUrl, "Look into it")
    }),
    text: (p) => `${p.reference} (from ${p.requestorName}) matches ${p.findings.length} earlier request(s):\n\n${
      p.findings.map((f) => `- ${f.reference || "—"}: ${f.message}`).join("\n")
    }\n\nLook into it: ${p.adminUrl}\n`
  },

  finance_daily_reminder: {
    subject: (p) =>
      p.overdue.length
        ? `${p.overdue.length} overdue and ${p.dueSoon.length} due soon — venue payments`
        : `${p.dueSoon.length} venue payment${p.dueSoon.length === 1 ? "" : "s"} due soon`,
    html: (p) => layout({
      heading: "Venue payments needing attention",
      lead: p.overdue.length
        ? `<strong>${p.overdue.length}</strong> approved request${p.overdue.length === 1 ? " is" : "s are"} past its due date, and <strong>${p.dueSoon.length}</strong> ${p.dueSoon.length === 1 ? "is" : "are"} due within ${p.dueSoonDays} days.`
        : `<strong>${p.dueSoon.length}</strong> request${p.dueSoon.length === 1 ? " is" : "s are"} due within ${p.dueSoonDays} days.`,
      body: [
        p.overdue.length ? `<h2 style="margin:20px 0 6px;font-size:15px;color:#e11d48">Overdue</h2>${table(p.overdue.map(reminderRow))}` : "",
        p.dueSoon.length ? `<h2 style="margin:20px 0 6px;font-size:15px;color:${INK}">Due soon</h2>${table(p.dueSoon.map(reminderRow))}` : ""
      ].join(""),
      cta: button(p.adminUrl, "Open the review queue")
    }),
    text: (p) => [
      p.overdue.length ? `Overdue:\n${p.overdue.map(reminderText).join("\n")}` : "",
      p.dueSoon.length ? `Due within ${p.dueSoonDays} days:\n${p.dueSoon.map(reminderText).join("\n")}` : "",
      `\nOpen the review queue: ${p.adminUrl}`
    ].filter(Boolean).join("\n\n") + "\n"
  }
};

function reminderRow(r) {
  return `<tr><td style="padding:8px 12px;border-bottom:1px solid ${LINE};font-size:14px;color:${INK}">
      <strong>${esc(r.reference)}</strong><span style="color:${SOFT}"> · ${esc(r.venueName || "—")}</span>
      <br><span style="color:${SOFT};font-size:13px">Due ${esc(formatDate(r.dueDate))}</span>
    </td><td style="padding:8px 12px;border-bottom:1px solid ${LINE};font-size:14px;font-weight:600;text-align:right;color:${INK};white-space:nowrap">${esc(money(r.outstandingPence))}</td></tr>`;
}

const reminderText = (r) => `  ${r.reference} — ${r.venueName || "—"} — due ${formatDate(r.dueDate)} — ${money(r.outstandingPence)}`;

/** Render a queued row. Unknown templates are reported, never silently dropped. */
export function render(template, payload) {
  const t = TEMPLATES[template];
  if (!t) throw new Error(`Unknown email template: ${template}`);
  return { subject: t.subject(payload), html: t.html(payload), text: t.text(payload) };
}

export const TEMPLATE_NAMES = Object.keys(TEMPLATES);
export { formatDateTime };
