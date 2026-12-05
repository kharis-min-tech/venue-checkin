/**
 * Duplicate-payment detection. Ported from the reference's duplicate rules.
 *
 * This is the feature's real purpose: the same venue invoice being paid twice,
 * once by the branch and once by the office, or re-submitted a month later
 * because nobody could tell it had already gone through. Every rule below is a
 * way that has actually happened.
 *
 * Findings are advisory, never silent. A `blocking` finding means the person
 * submitting is shown it and has to confirm, the request is marked FLAGGED,
 * and it can't be approved until someone with the admin passcode clears the
 * flag with a reason. Nothing is ever refused outright on suspicion.
 */
import { all, first, inList } from "./db.js";
import { normalizeInvoiceNumber } from "./normalize.js";
import { addDays } from "./dates.js";
import { formatMoney } from "./money.js";
import { ACTIVE_SQL } from "./workflow.js";

export const DUPLICATE_CODES = {
  SAME_INVOICE_FULL: { blocking: true, label: "Same invoice, same amount, same venue" },
  SAME_INVOICE_SAME_AMOUNT: { blocking: true, label: "Same invoice number and amount" },
  SAME_FILE: { blocking: true, label: "The same file has been uploaded before" },
  SAME_VENUE_DATE_AMOUNT: { blocking: true, label: "Same venue, date and amount" },
  SAME_NUMBER_OTHER_VENUE: { blocking: false, label: "Same invoice number at a different venue" },
  OTHER_BRANCH: { blocking: false, label: "Another branch has requested this invoice" }
};

/**
 * candidate: { id, venueId, venueName, branchId, branchName, invoiceNumber,
 *              requestedPence, invoiceTotalPence, bookingDates[], invoiceDocumentId }
 */
export async function findDuplicates(env, candidate, settings) {
  const findings = [];
  const seen = new Set();
  const normalizedNumber = normalizeInvoiceNumber(candidate.invoiceNumber);
  const excludeId = candidate.id || "";

  const push = (code, row, message) => {
    const key = `${code}:${row ? row.id : ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      code,
      blocking: DUPLICATE_CODES[code].blocking,
      label: DUPLICATE_CODES[code].label,
      message,
      requestId: row ? row.id : null,
      reference: row ? row.reference : null,
      status: row ? row.status : null,
      requestorName: row ? `${row.first_name || ""} ${row.last_name || ""}`.trim() : null,
      submittedAt: row ? row.submitted_at : null
    });
  };

  const SELECT = `SELECT r.id, r.reference, r.status, r.first_name, r.last_name, r.submitted_at,
                         r.requested_pence, r.approved_pence, r.paid_pence, r.branch_id,
                         r.venue_id, r.invoice_number, b.name AS branch_name
                    FROM vp_requests r
                    LEFT JOIN vp_branches b ON b.id = r.branch_id`;

  // ── Same invoice number at the same venue ────────────────────────────────
  if (normalizedNumber) {
    const sameInvoice = await all(
      env,
      `${SELECT}
        WHERE r.venue_id = ? AND r.id <> ? AND r.status IN ${ACTIVE_SQL}
          AND r.invoice_id IN (SELECT id FROM vp_invoices WHERE venue_id = ? AND normalized_invoice_number = ?)
        ORDER BY r.submitted_at DESC LIMIT 10`,
      candidate.venueId, excludeId, candidate.venueId, normalizedNumber
    );
    for (const row of sameInvoice) {
      const sameAmount = Number(row.requested_pence) === candidate.requestedPence;
      if (sameAmount && Number(row.paid_pence) > 0) {
        push("SAME_INVOICE_FULL", row,
          `${row.reference} is for the same invoice and the same amount (${formatMoney(row.requested_pence)}) at this venue, and ${formatMoney(row.paid_pence)} of it has already been paid.`);
      } else if (sameAmount) {
        push("SAME_INVOICE_SAME_AMOUNT", row,
          `${row.reference} already asks for ${formatMoney(row.requested_pence)} against invoice ${row.invoice_number} at this venue (${row.status.replace(/_/g, " ").toLowerCase()}).`);
      } else if (row.branch_id && candidate.branchId && row.branch_id !== candidate.branchId) {
        push("OTHER_BRANCH", row,
          `${row.branch_name || "Another branch"} has a request against the same invoice (${row.reference}, ${formatMoney(row.requested_pence)}). Together they must not exceed the invoice total.`);
      }
    }

    // ── The same number recorded against a different venue ─────────────────
    const otherVenue = await all(
      env,
      `${SELECT}
        WHERE r.id <> ? AND r.status IN ${ACTIVE_SQL} AND r.venue_id <> ?
          AND r.invoice_id IN (SELECT id FROM vp_invoices WHERE normalized_invoice_number = ? AND venue_id <> ?)
        ORDER BY r.submitted_at DESC LIMIT 5`,
      excludeId, candidate.venueId, normalizedNumber, candidate.venueId
    );
    for (const row of otherVenue) {
      push("SAME_NUMBER_OTHER_VENUE", row,
        `Invoice number ${row.invoice_number} is also recorded against a different venue (${row.reference}). Worth a look in case the venue was picked wrongly.`);
    }
  }

  // ── The identical file ───────────────────────────────────────────────────
  if (candidate.invoiceDocumentId) {
    const doc = await first(env, `SELECT sha256 FROM vp_documents WHERE id = ?`, candidate.invoiceDocumentId);
    if (doc) {
      const same = await all(
        env,
        `${SELECT}
          WHERE r.id <> ? AND r.status IN ${ACTIVE_SQL}
            AND r.id IN (SELECT request_id FROM vp_documents WHERE sha256 = ? AND request_id IS NOT NULL)
          ORDER BY r.submitted_at DESC LIMIT 5`,
        excludeId, doc.sha256
      );
      for (const row of same) {
        push("SAME_FILE", row,
          `The invoice file attached here is byte-for-byte the same as the one on ${row.reference}.`);
      }
    }
  }

  // ── Same venue, overlapping booking date, same amount ────────────────────
  const dates = (candidate.bookingDates || []).filter(Boolean);
  if (dates.length && candidate.requestedPence) {
    const windowDays = settings.duplicateWindowDays || 30;
    const { sql, binds } = inList(dates);
    const earliest = addDays(dates.slice().sort()[0], -windowDays);
    const rows = await all(
      env,
      `${SELECT}
        WHERE r.venue_id = ? AND r.id <> ? AND r.status IN ${ACTIVE_SQL}
          AND r.requested_pence = ?
          AND (r.submitted_at IS NULL OR substr(r.submitted_at, 1, 10) >= ?)
          AND r.id IN (SELECT request_id FROM vp_booking_dates WHERE date IN (${sql}))
        ORDER BY r.submitted_at DESC LIMIT 5`,
      candidate.venueId, excludeId, candidate.requestedPence, earliest, ...binds
    );
    for (const row of rows) {
      push("SAME_VENUE_DATE_AMOUNT", row,
        `${row.reference} is for the same venue, one of the same dates and the same amount (${formatMoney(row.requested_pence)}).`);
    }
  }

  const blocking = findings.filter((f) => f.blocking);
  return { findings, blocking, hasBlocking: blocking.length > 0 };
}
