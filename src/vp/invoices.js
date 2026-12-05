/**
 * Supplier invoices. Ported from the reference's src/lib/services/invoices.ts.
 *
 * One row per real invoice, identified by venue + normalised invoice number.
 * Several requests can draw on the same invoice (a deposit, then instalments,
 * then the balance) and the register's job is that their combined active
 * amounts never exceed what the invoice is actually for.
 *
 * That rule can't be a CHECK constraint, because it spans rows. It is enforced
 * where every money rule here is enforced: as a condition on the statement
 * inside the batch, so a request that would break it writes nothing at all.
 * See requestedGuardSql below, which requests.js and the admin approval path
 * both use.
 */
import { nowISO } from "../util.js";
import { all, first, uuid } from "./db.js";
import { normalizeInvoiceNumber } from "./normalize.js";
import { ACTIVE_SQL } from "./workflow.js";

/**
 * Create the invoice row if it isn't there, and return it either way without
 * changing it. `DO UPDATE SET … = vp_invoices.…` is how SQLite's UPSERT is
 * made to RETURNING the existing row: a no-op update still counts as a hit.
 */
export function invoiceUpsertStatement(env, { venueId, branchId, invoiceNumber, invoiceDate, totalPence }) {
  return env.DB.prepare(
    `INSERT INTO vp_invoices
       (id, venue_id, branch_id, invoice_number, normalized_invoice_number, invoice_date, total_pence, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (venue_id, normalized_invoice_number)
       DO UPDATE SET total_pence = vp_invoices.total_pence
     RETURNING id, total_pence, invoice_date, invoice_number`
  ).bind(
    uuid(), venueId, branchId, invoiceNumber, normalizeInvoiceNumber(invoiceNumber),
    invoiceDate, totalPence, nowISO()
  );
}

export async function getInvoiceByNumber(env, venueId, invoiceNumber) {
  return first(
    env,
    `SELECT * FROM vp_invoices WHERE venue_id = ? AND normalized_invoice_number = ?`,
    venueId, normalizeInvoiceNumber(invoiceNumber)
  );
}

/**
 * The invoice rule as a SQL fragment, built with the Params helper so each
 * value is bound once however many times it appears.
 *
 * True when `requestedPence` can still be asked for against the invoice
 * identified by venue + normalised number, ignoring the request with id
 * `excludeId` (so editing a request does not count itself twice).
 *
 * This is the invariant a CHECK constraint cannot express, because it spans
 * rows: put it in the WHERE clause of the statement that moves the money and
 * a request that would break it writes nothing at all.
 */
export function requestedGuard(p, { requestedPence, venueId, normalizedNumber, excludeId }) {
  const venue = p.ref("vpInvVenue", venueId);
  const num = p.ref("vpInvNum", normalizedNumber);
  const requested = p.ref("vpRequested", requestedPence);
  const exclude = p.ref("vpExclude", excludeId || "");
  return `
      ${requested} + COALESCE((
            SELECT SUM(r2.requested_pence) FROM vp_requests r2
             WHERE r2.invoice_id = (SELECT id FROM vp_invoices
                                     WHERE venue_id = ${venue} AND normalized_invoice_number = ${num})
               AND r2.status IN ${ACTIVE_SQL}
               AND r2.id <> ${exclude}
          ), 0)
      <= (SELECT total_pence FROM vp_invoices WHERE venue_id = ${venue} AND normalized_invoice_number = ${num})`;
}

/** A subquery for one column of that invoice, sharing the same bound values. */
export function invoiceColumn(p, column, venueId, normalizedNumber) {
  const venue = p.ref("vpInvVenue", venueId);
  const num = p.ref("vpInvNum", normalizedNumber);
  return `(SELECT ${column} FROM vp_invoices WHERE venue_id = ${venue} AND normalized_invoice_number = ${num})`;
}

/** What is already committed against an invoice — for the message when it won't fit. */
export async function invoiceCommitments(env, venueId, invoiceNumber, excludeId = "") {
  const invoice = await getInvoiceByNumber(env, venueId, invoiceNumber);
  if (!invoice) return { invoice: null, requestedPence: 0, approvedPence: 0, paidPence: 0, remainingPence: null, requests: [] };
  const rows = await all(
    env,
    `SELECT id, reference, status, requested_pence, approved_pence, paid_pence, first_name, last_name, created_at
       FROM vp_requests
      WHERE invoice_id = ? AND status IN ${ACTIVE_SQL} AND id <> ?
      ORDER BY created_at`,
    invoice.id, excludeId
  );
  const sum = (key) => rows.reduce((t, r) => t + Number(r[key] || 0), 0);
  const requestedPence = sum("requested_pence");
  return {
    invoice: {
      id: invoice.id,
      invoiceNumber: invoice.invoice_number,
      invoiceDate: invoice.invoice_date,
      totalPence: Number(invoice.total_pence)
    },
    requestedPence,
    approvedPence: sum("approved_pence"),
    paidPence: sum("paid_pence"),
    remainingPence: Number(invoice.total_pence) - requestedPence,
    requests: rows.map((r) => ({
      id: r.id,
      reference: r.reference,
      status: r.status,
      requestedPence: Number(r.requested_pence || 0),
      approvedPence: Number(r.approved_pence || 0),
      paidPence: Number(r.paid_pence || 0),
      requestorName: `${r.first_name} ${r.last_name}`.trim()
    }))
  };
}
