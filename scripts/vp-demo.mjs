#!/usr/bin/env node
/**
 * Fill the LOCAL database with about two years of Venue Payments history, so
 * the finance dashboard can be looked at with data of a realistic shape.
 *
 *   npm run vp:demo            # add the history
 *   npm run vp:demo -- --reset # clear the vp_ tables first
 *
 * It refuses to run against the remote database. Not by checking a flag and
 * hoping, but by three independent refusals:
 *
 *   1. any argument resembling --remote, --env or an account id is rejected
 *      before anything else happens;
 *   2. CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are removed from the
 *      environment the wrangler child process inherits, so even a wrangler
 *      that wanted to reach the network has no credentials to do it with;
 *   3. every wrangler call it makes passes --local explicitly.
 *
 * Demo data in the real database would be indistinguishable from real
 * requests within a week, and the ledger is append-only by design — there
 * would be no clean way back.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { generateDemoData } from "./vp-demo-data.mjs";

const VP_START = "-- >>> VENUE PAYMENTS";
const VP_END = "-- <<< VENUE PAYMENTS";

/** The `vp_` DDL as schema.sql holds it: generated, current, and idempotent. */
function vpSchemaBlock() {
  const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  const from = schema.indexOf(VP_START);
  const to = schema.indexOf(VP_END, from);
  if (from === -1 || to === -1) {
    throw new Error("schema.sql has no Venue Payments block — run `npm run vp:ddl`");
  }
  return schema.slice(from, to);
}

const DATABASE = "venue-checkin-db";

// ── refusal 1: the arguments ──
const FORBIDDEN = /^--(remote|env|preview|account[-_]?id|experimental-remote)\b/i;
const args = process.argv.slice(2);
const offending = args.find((a) => FORBIDDEN.test(a));
if (offending) {
  console.error(`
Refusing to run.

  "${offending}" would point this at a database that isn't the local one.

This script writes about two years of invented requests, invoices, payments
and ledger lines. In the real database they would be indistinguishable from
genuine requests within a week, and the ledger is append-only by design, so
there would be no clean way back.

It only ever runs against the local database. Drop the argument and try again.
`.trim());
  process.exit(1);
}

const reset = args.includes("--reset");
const numeric = (name, fallback, min, max) => {
  const raw = (args.find((a) => a.startsWith(`--${name}=`)) || "").split("=")[1];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    console.error(`--${name} must be a whole number between ${min} and ${max}.`);
    process.exit(1);
  }
  return value;
};
const months = numeric("months", 24, 1, 120);
const seed = numeric("seed", 20260305, 0, Number.MAX_SAFE_INTEGER);

// ── refusal 2: no credentials in the child's environment ──
const childEnv = { ...process.env };
for (const key of [
  "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_EMAIL", "CF_API_TOKEN", "CF_ACCOUNT_ID"
]) {
  delete childEnv[key];
}

// ── refusal 3: --local on every call ──
//
// Wrangler is run through node with its own entry point rather than through
// npx: npx is a .cmd shim on Windows, which recent Node versions refuse to
// spawn without a shell, and going through a shell would mean quoting a
// temporary path correctly on three platforms.
const WRANGLER = new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url);

function d1(sqlFile) {
  return execFileSync(
    process.execPath,
    [WRANGLER.pathname.replace(/^\/([A-Za-z]:)/, "$1"),
     "d1", "execute", DATABASE, "--local", `--file=${sqlFile}`, "-y"],
    { env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }
  );
}

/** Branch names come from src/config.js, so the demo matches the real lists. */
function branchNames() {
  const source = readFileSync(new URL("../src/config.js", import.meta.url), "utf8");
  const block = source.match(/export const BRANCHES\s*=\s*\[([\s\S]*?)\]/);
  if (!block) return ["Peckham", "Croydon", "Woolwich", "Lewisham"];
  return [...block[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1]);
}

const TABLES = [
  "vp_rate_limits", "vp_counters", "vp_audit_log", "vp_outbox", "vp_documents",
  "vp_ledger", "vp_payments", "vp_status_history", "vp_request_comments",
  "vp_booking_dates", "vp_requests", "vp_invoices", "vp_venue_aliases",
  "vp_venues", "vp_settings", "vp_departments", "vp_branches"
];

const TRIGGERS = [
  "vp_audit_log_no_update", "vp_audit_log_no_delete",
  "vp_payments_no_update", "vp_payments_no_delete",
  "vp_ledger_no_update", "vp_ledger_no_delete",
  "vp_requests_reference_permanent", "vp_requests_no_delete_submitted",
  "vp_requests_no_undraft", "vp_requests_final",
  "vp_requests_paid_via_correction", "vp_requests_valid_transition"
];

const dir = mkdtempSync(join(tmpdir(), "vp-demo-"));
const write = (name, sql) => {
  const file = join(dir, name);
  writeFileSync(file, sql, "utf8");
  return file;
};

try {
  const branches = branchNames();
  const endDate = new Date().toISOString().slice(0, 10);

  if (reset) {
    console.log("Clearing the local vp_ tables…");
    // The append-only triggers refuse a DELETE, which is exactly their job.
    // Dropping and rebuilding them around the clear-out is the honest way to
    // do this locally, and the migration puts them straight back.
    d1(write("00-reset.sql", [
      ...TRIGGERS.map((t) => `DROP TRIGGER IF EXISTS ${t};`),
      ...TABLES.map((t) => `DELETE FROM ${t};`)
    ].join("\n")));
    console.log("Re-applying the schema, so the triggers come back…");
    // The generated block from schema.sql, not the migrations. Every statement
    // in it is CREATE … IF NOT EXISTS, so re-applying it to a database that
    // still has its tables does nothing but put the triggers back — which is
    // the whole point here. Migrations can't do that: an ALTER TABLE is not
    // idempotent, so replaying one against a database that already has the
    // column stops with "duplicate column name". And the block is generated
    // from src/vp/ddl.js, so it cannot fall behind the real schema.
    d1(write("01-schema.sql", vpSchemaBlock()));
  }

  console.log(`Generating ${months} months of history to ${endDate}…`);
  const { statements, summary } = generateDemoData({ branches, endDate, months, seed });

  // One file of batched statements. Wrangler's --file takes a whole script, so
  // this is a single round trip rather than a few thousand.
  console.log(`Writing ${statements.length} statements to the local database…`);
  d1(write("02-demo.sql", `${statements.map((s) => `${s};`).join("\n")}\n`));

  const money = (pence) =>
    `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  console.log(`
Done. The local database now holds:

  ${summary.requests} requests across ${branches.length} branches and 12 venues
    ${summary.paid} paid in full
    ${summary.partiallyPaid} part-paid
    ${summary.approved} approved, not yet paid
    ${summary.submitted} still awaiting a decision
    ${summary.rejected} rejected, ${summary.cancelled} cancelled

  ${money(summary.requestedPence)} requested
  ${money(summary.approvedPence)} approved
  ${money(summary.paidPence)} paid

Have a look:

  npm run dev
  then open  http://localhost:8787/venue-payments/admin/
  and sign in with either passcode from .dev.vars — VENUE_PAYMENTS_PASSCODE for
  the venues team, VENUE_PAYMENTS_OFFICE_PASSCODE for the church office. The
  passcode decides which team you are, and the two see different buttons.

The dashboard's figures are rebuilt from the ledger on every request, so the
12-month breakdown, the balances and every drill-down all reconcile.
`.trimStart());
} catch (err) {
  const detail = err.stderr ? String(err.stderr) : err.message;
  console.error("\nThe demo data could not be loaded.\n");
  console.error(detail.trim());
  console.error(`
If the tables don't exist yet, create them first:

  npm run vp:migrate:local
`.trim());
  process.exit(1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
