/**
 * Admin-editable settings. Ported from the reference's src/lib/settings.ts.
 *
 * Each setting has a default here, a type, and a label for the admin screen.
 * Only the defaults live in code — a changed value is a row in vp_settings, so
 * finance can adjust these without a deploy.
 *
 * Secrets are NOT settings. VENUE_PAYMENTS_PASSCODE stays a Worker secret and
 * is changed with `wrangler secret put`; the settings screen shows that
 * command rather than offering a field.
 */
import { all, first, uuid } from "./db.js";
import { nowISO } from "../util.js";

export const SETTING_DEFS = {
  // The storage key is still financeTeamEmail. Renaming it would orphan the
  // stored row on any database where it has already been edited, for no gain
  // the user can see — what they read is the label.
  financeTeamEmail: {
    type: "email",
    label: "Venues team email",
    help: "Where new requests and the daily reminder go — the team who check the booking is real. Defaults to VENUE_PAYMENTS_VENUES_EMAIL in wrangler.jsonc."
  },
  officeEmail: {
    type: "email",
    label: "Church office email",
    help: "Where a request goes once the venues team approve it and send it on to be paid. Defaults to VENUE_PAYMENTS_OFFICE_EMAIL in wrangler.jsonc."
  },
  maxUploadMb: {
    type: "int", min: 1, max: 50, default: 20,
    label: "Maximum file size (MB)",
    help: "Per uploaded file."
  },
  financialYearStartMonth: {
    type: "int", min: 1, max: 12, default: 1,
    label: "Financial year starts in",
    help: "Used for the year-to-date figures and the 12-month breakdown."
  },
  dueSoonDays: {
    type: "int", min: 1, max: 60, default: 7,
    label: "“Due soon” means within (days)",
    help: "Also decides who appears in the daily reminder email."
  },
  allowSelfApproval: {
    type: "bool", default: false,
    label: "Allow approving your own request",
    help: "Off by default: a request submitted under the same name as the signed-in admin can't be approved by them."
  },
  notifyFinanceOnSubmit: {
    type: "bool", default: true,
    label: "Email the venues team on every submission",
    help: "Turn off to rely on the review queue and the daily reminder instead."
  },
  reminderHour: {
    type: "int", min: 0, max: 23, default: 8,
    label: "Send the daily reminder at (hour, UK time)",
    help: "The due-soon and overdue summary for the venues team."
  },
  duplicateWindowDays: {
    type: "int", min: 1, max: 365, default: 30,
    label: "Look for duplicates within (days)",
    help: "How far back the same venue, date and amount counts as a possible duplicate."
  },
  venueSimilarityThreshold: {
    type: "decimal", min: 0.2, max: 0.95, default: 0.45,
    label: "Flag similar venue names above",
    help: "0 to 1. Lower catches more possible duplicates and asks more questions."
  }
};

/**
 * The settings schema as the admin page needs it: key, label, help and type,
 * in the order SETTING_DEFS declares them.
 *
 * The page used to carry its own copy of the labels, which meant adding a
 * setting here left it invisible in the UI — exactly what happened to
 * officeEmail, so nobody could change the church office address at all. One
 * source, sent down the wire, makes that impossible rather than merely
 * unlikely.
 */
export function settingFields() {
  return Object.entries(SETTING_DEFS).map(([key, def]) => ({
    key, label: def.label, help: def.help, type: def.type
  }));
}

/** Defaults, with the ones that come from wrangler.jsonc filled in. */
export function defaultSettings(env) {
  const out = {};
  for (const [key, def] of Object.entries(SETTING_DEFS)) out[key] = def.default;
  // VENUE_PAYMENTS_FINANCE_EMAIL is read as a fallback because it is what the
  // first deployment set, before there were two teams. A deployment that only
  // has the old variable keeps working and keeps sending new requests to it.
  out.financeTeamEmail =
    (env && (env.VENUE_PAYMENTS_VENUES_EMAIL || env.VENUE_PAYMENTS_FINANCE_EMAIL)) || "";
  out.officeEmail = (env && env.VENUE_PAYMENTS_OFFICE_EMAIL) || "";
  return out;
}

/**
 * Where new requests, the daily reminder and send-backs go: the venues team.
 */
export function venuesEmail(env, settings) {
  return (
    (settings && settings.financeTeamEmail) ||
    (env && (env.VENUE_PAYMENTS_VENUES_EMAIL || env.VENUE_PAYMENTS_FINANCE_EMAIL)) ||
    ""
  );
}

/**
 * Where "this is approved, please pay it" goes: the church office.
 *
 * Falls back to the venues team rather than to nothing. An unset office
 * address should mean the handover email lands somewhere a person reads, not
 * that it is silently dropped — the handover itself still happened, and the
 * request is sitting in the office queue either way.
 */
export function officeEmail(env, settings) {
  return (
    (settings && settings.officeEmail) ||
    (env && env.VENUE_PAYMENTS_OFFICE_EMAIL) ||
    venuesEmail(env, settings)
  );
}

function coerce(def, raw) {
  if (def.type === "bool") return raw === true || raw === 1 || raw === "1" || raw === "true";
  if (def.type === "int") {
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n) || n < def.min || n > def.max) return undefined;
    return n;
  }
  if (def.type === "decimal") {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < def.min || n > def.max) return undefined;
    return Math.round(n * 100) / 100;
  }
  const s = String(raw ?? "").trim().slice(0, 200);
  if (def.type === "email" && s && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return undefined;
  return s;
}

/** Every setting, defaults overlaid with whatever is stored. */
export async function getSettings(env) {
  const out = defaultSettings(env);
  for (const row of await all(env, `SELECT key, value FROM vp_settings`)) {
    const def = SETTING_DEFS[row.key];
    if (!def) continue;
    let parsed;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      continue;
    }
    const value = coerce(def, parsed);
    if (value !== undefined) out[row.key] = value;
  }
  return out;
}

/**
 * Validate a map of changes. Returns { values, fields } — values holds only
 * the settings that actually changed, so the audit log records real edits.
 */
export async function prepareSettingsUpdate(env, raw) {
  const current = await getSettings(env);
  const values = {};
  const fields = {};
  for (const [key, def] of Object.entries(SETTING_DEFS)) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const value = coerce(def, raw[key]);
    if (value === undefined) {
      fields[key] =
        def.type === "email" ? "Enter a valid email address"
        : def.type === "decimal" ? `Enter a number between ${def.min} and ${def.max}`
        : `Enter a whole number between ${def.min} and ${def.max}`;
      continue;
    }
    if (value !== current[key]) values[key] = value;
  }
  return { values, fields, current, ok: Object.keys(fields).length === 0 };
}

/** Statements that store the changed settings, for inclusion in a batch. */
export function settingsStatements(env, values, adminName) {
  const at = nowISO();
  return Object.entries(values).map(([key, value]) =>
    env.DB.prepare(
      `INSERT INTO vp_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`
    ).bind(key, JSON.stringify(value), at, adminName)
  );
}

/** One setting, without loading them all — used by the cron handler. */
export async function getSetting(env, key) {
  const row = await first(env, `SELECT value FROM vp_settings WHERE key = ?`, key);
  if (!row) return defaultSettings(env)[key];
  try {
    const value = coerce(SETTING_DEFS[key], JSON.parse(row.value));
    return value === undefined ? defaultSettings(env)[key] : value;
  } catch {
    return defaultSettings(env)[key];
  }
}

export { uuid };
