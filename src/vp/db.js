/**
 * D1 helpers shared by the Venue Payments services.
 *
 * Why these exist: the reference runs each change in a Postgres transaction
 * with `SELECT … FOR UPDATE`, so it can read, decide, then write. D1 has no
 * row locks and no BEGIN/COMMIT — the only atomic unit is env.DB.batch(),
 * which runs its statements in one implicit transaction but can't branch
 * part-way through.
 *
 * So every multi-step money change here is written as ONE batch in which the
 * decisive statement and every statement that depends on it carry the SAME
 * guard in their WHERE clause (see `guarded` below). Whoever loses a race
 * writes nothing at all rather than something half-applied, and the loss is
 * detected afterwards from meta.changes. The CHECK constraints and triggers in
 * src/vp/ddl.js are the backstop: if a guard were ever wrong, the whole batch
 * aborts instead of recording bad money.
 */
import { ConflictError } from "./errors.js";

export const uuid = () => crypto.randomUUID();

export const bool = (v) => (v ? 1 : 0);

/** JSON for a TEXT column — undefined and null both become NULL. */
export const toJson = (v) => (v === null || v === undefined ? null : JSON.stringify(v));

export function fromJson(v, fallback = null) {
  if (v === null || v === undefined || v === "") return fallback;
  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
}

/**
 * Mark the statement in a batch whose meta.changes decides whether the change
 * happened. `run` returns the results; `check` throws ConflictError when the
 * guarded statement matched no rows.
 */
export function guarded(stmt, message) {
  return { stmt, message };
}

/**
 * Run a batch. Entries are either plain D1 statements or guarded() wrappers.
 * Every guarded entry must have changed at least one row, otherwise its
 * message is raised as a ConflictError — and because the dependent statements
 * carry the same WHERE guard, nothing was written.
 */
export async function runBatch(env, entries) {
  const list = entries.filter(Boolean);
  const results = await env.DB.batch(list.map((e) => (e.stmt ? e.stmt : e)));
  list.forEach((e, i) => {
    if (e.stmt && !(results[i] && results[i].meta && results[i].meta.changes > 0)) {
      throw new ConflictError(e.message);
    }
  });
  return results;
}

/** One row, or null. */
export async function first(env, sql, ...binds) {
  return env.DB.prepare(sql).bind(...binds).first();
}

/** All rows (never null). */
export async function all(env, sql, ...binds) {
  const res = await env.DB.prepare(sql).bind(...binds).all();
  return res.results || [];
}

/** A single scalar from `SELECT <expr> AS v …`. */
export async function scalar(env, sql, ...binds) {
  const row = await first(env, sql, ...binds);
  return row ? row.v : null;
}

/**
 * Build "?, ?, ?" and the binds for an IN (…) list. Returns a placeholder of
 * NULL for an empty list, so `x IN (NULL)` is simply false rather than a
 * syntax error.
 */
export function inList(values) {
  const list = [...values];
  return { sql: list.length ? list.map(() => "?").join(", ") : "NULL", binds: list };
}

/**
 * Numbered-parameter builder.
 *
 * The guarded statements in this feature mention the same value several times
 * — a venue id and an invoice number appear in the SET list, in the guard, and
 * in a correlated subquery. Repeating binds positionally is how an off-by-one
 * bug gets written, so these statements use ?1-style parameters and this
 * builder hands out the numbers:
 *
 *   const p = new Params();
 *   `… WHERE venue_id = ${p.ref("venue", venueId)} … AND v2 = ${p.ref("venue", venueId)}`
 *   env.DB.prepare(sql).bind(...p.values)
 *
 * `add` is a fresh parameter each time; `ref` reuses the one with that name, so
 * a repeated value is bound once and can't drift out of step with its uses.
 */
export class Params {
  constructor() {
    this.values = [];
    this.named = new Map();
  }
  add(value) {
    this.values.push(value);
    return `?${this.values.length}`;
  }
  ref(name, value) {
    if (!this.named.has(name)) {
      this.values.push(value);
      this.named.set(name, this.values.length);
    }
    return `?${this.named.get(name)}`;
  }
}
