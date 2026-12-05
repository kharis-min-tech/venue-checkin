/**
 * Money for Venue Payments. Everything is integer pence, as elsewhere in this
 * repo (requisitions.total_cost_pence), so sums never drift the way floats do.
 *
 * The parsing and formatting primitives live in src/util.js and are shared
 * with the requisitions feature; this module adds what the ported reporting
 * code expects.
 */
import { poundsToPence, formatPence } from "../util.js";

/** £1,000,000 sanity cap on a single amount, matching the requisitions cap. */
export const MAX_PENCE = 100000000;

const MONEY_RE = /^-?\d{1,10}(\.\d{1,2})?$/;

/** Strip the things people type around an amount: "£1,234.50 " -> "1234.50". */
export function stripMoney(v) {
  return typeof v === "string" ? v.replace(/[£$€,\s]/g, "") : v;
}

export function isMoneyString(v) {
  return MONEY_RE.test(String(stripMoney(v) ?? "").trim());
}

/**
 * Parse an entered amount to integer pence, or null if it isn't a valid
 * non-negative amount with at most two decimals. (src/util.js already does
 * exactly this — re-exported under the name the ported code uses.)
 */
export const toPence = poundsToPence;

/** Like toPence but accepts a leading minus, for adjustments. */
export function toSignedPence(value) {
  const s = String(stripMoney(value) ?? "").trim();
  if (!MONEY_RE.test(s)) return null;
  const negative = s.startsWith("-");
  const pence = poundsToPence(negative ? s.slice(1) : s);
  if (pence === null) return null;
  return negative ? -pence : pence;
}

/** 123450 -> "£1,234.50". The one place the currency symbol is added. */
export function formatMoney(pence) {
  if (pence === null || pence === undefined) return "—";
  return `£${formatPence(pence)}`;
}

/** Plain pounds-and-pence for CSV columns: 123450 -> "1234.50". */
export function penceToPounds(pence) {
  const n = Math.round(Number(pence) || 0);
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}
