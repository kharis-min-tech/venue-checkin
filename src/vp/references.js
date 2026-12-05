/**
 * VPR-YYYY-NNNNN references. Ported from the reference's src/lib/references.ts.
 *
 * The counter is bumped with an atomic UPSERT … RETURNING inside the same
 * batch as the submission, so two submissions arriving together can never be
 * given the same number, and a reference is never burnt by a batch that the
 * database then rejects. Once assigned, a reference never changes and is never
 * reused — the vp_requests_reference_permanent trigger makes that hold even
 * against a hand-written UPDATE.
 */

export function formatReference(year, n) {
  return `VPR-${year}-${String(n).padStart(5, "0")}`;
}

export const REFERENCE_RE = /^VPR-\d{4}-\d{5,}$/;

/** The statement that claims the next number for `year`. */
export function nextReferenceStatement(env, year) {
  return env.DB.prepare(
    `INSERT INTO vp_counters (year, last_value) VALUES (?, 1)
     ON CONFLICT (year) DO UPDATE SET last_value = last_value + 1
     RETURNING last_value`
  ).bind(year);
}

/**
 * Claim the next reference for `year`. Run on its own (not inside the
 * submission batch) only where a reference is needed before the batch is
 * built; the number is then used by that batch, and a failed batch simply
 * leaves a gap, which is harmless — references must be unique, not contiguous.
 */
export async function nextReference(env, year) {
  const row = await nextReferenceStatement(env, year).first();
  return formatReference(year, Number(row.last_value));
}
