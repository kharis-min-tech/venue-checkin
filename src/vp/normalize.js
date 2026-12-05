/**
 * Normalisation used for matching — duplicate detection and venue search.
 * Never shown to anyone. Ported from the reference's src/lib/normalize.ts.
 *
 * The reference leans on Postgres `pg_trgm` for fuzzy name matching
 * (`similarity()` and the `%` operator). D1 is SQLite with no extensions, so
 * `similarity()` below is a plain-JS trigram comparison instead: SQL narrows
 * the candidates with normalised LIKE / prefix matching, and the scoring and
 * thresholds happen here, at the same 0.45 / 0.6 cut-offs the reference uses.
 */

export function normalizeText(v) {
  return (v ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** "The Spurgeon's Centre, Ltd." -> "spurgeons centre ltd" */
export function normalizeVenueName(v) {
  return normalizeText(String(v ?? "").replace(/['’`]/g, "")).replace(/^(the )/, "");
}

/** "se1 6sd" -> "SE16SD" */
export function normalizePostcode(v) {
  return (v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** "INV-00123 " -> "INV00123" (case, space and punctuation insensitive). */
export function normalizeInvoiceNumber(v) {
  return String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function normalizeTxRef(v) {
  return String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function normalizeEmail(v) {
  return String(v ?? "").trim().toLowerCase();
}

export function normalizePhone(v) {
  const digits = (v ?? "").replace(/[^0-9+]/g, "");
  return digits.startsWith("+44") ? "0" + digits.slice(3) : digits;
}

/** Trim, and turn an empty string into null. */
export function blankToNull(v) {
  const t = String(v ?? "").trim();
  return t === "" ? null : t;
}

/** UK postcode format check (lenient about the space). */
export const UK_POSTCODE_RE = /^([A-Z]{1,2}\d[A-Z\d]?|GIR) ?\d[A-Z]{2}$/i;

// ───────────────────────────── Fuzzy matching ─────────────────────────────

// Postgres pads each word with two spaces before and one after, then takes
// every three-character window. Matching that keeps the scores — and so the
// thresholds the reference chose — comparable.
function trigrams(s) {
  const out = new Set();
  for (const word of String(s).split(" ").filter(Boolean)) {
    const padded = `  ${word} `;
    for (let i = 0; i < padded.length - 2; i++) out.add(padded.slice(i, i + 3));
  }
  return out;
}

/**
 * Similarity of two already-normalised strings, 0..1, as pg_trgm computes it:
 * shared trigrams / total distinct trigrams (the Jaccard index).
 */
export function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = trigrams(a);
  const B = trigrams(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const t of A) if (B.has(t)) shared++;
  return shared / (A.size + B.size - shared);
}

/**
 * The longest search text allowed into a LIKE pattern.
 *
 * D1's SQLite refuses any LIKE or GLOB pattern longer than 50 characters
 * ("LIKE or GLOB pattern too complex"), so text from a search box is capped
 * before it gets there. Without this, a long paste in the search field would
 * surface as a database error rather than simply no results.
 */
export const MAX_LIKE_TEXT = 40;

/** A LIKE pattern with SQLite's wildcards escaped (used with ESCAPE '\'). */
export function likePattern(q) {
  const text = String(q ?? "").slice(0, MAX_LIKE_TEXT).replace(/[%_\\]/g, (m) => "\\" + m);
  return `%${text}%`;
}
