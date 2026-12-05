/**
 * Branches and departments.
 *
 * Branches are seeded from BRANCHES in src/config.js — the same list the
 * booking form and the requisitions form offer, so a name means the same thing
 * everywhere. They are seeded, not read live, because a request keeps the
 * branch it was filed against even if the list later changes, and the reports
 * join to it.
 *
 * Departments have no equivalent in config.js, so they are created in the
 * admin area. Both are deactivated rather than deleted: a branch with two
 * years of spend behind it must keep answering to its id.
 */
import { BRANCHES } from "../config.js";
import { nowISO } from "../util.js";
import { all, first, uuid } from "./db.js";
import { UserError, NotFoundError, isUniqueViolation } from "./errors.js";
import { auditStatement } from "./audit.js";
import { blankToNull } from "./normalize.js";

/**
 * Make sure every branch in config.js exists. Cheap, idempotent and safe to
 * call on any request: INSERT OR IGNORE on a unique name.
 */
export async function ensureBranches(env) {
  const at = nowISO();
  const existing = new Set(
    (await all(env, `SELECT name FROM vp_branches`)).map((r) => r.name)
  );
  const missing = BRANCHES.filter((name) => !existing.has(name));
  if (!missing.length) return 0;
  await env.DB.batch(
    missing.map((name) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO vp_branches (id, name, is_active, created_at) VALUES (?, ?, 1, ?)`
      ).bind(uuid(), name, at)
    )
  );
  return missing.length;
}

const view = (row) => ({ id: row.id, name: row.name, isActive: !!row.is_active });

export async function listBranches(env, { includeInactive = false } = {}) {
  const rows = await all(
    env,
    `SELECT id, name, is_active FROM vp_branches
      ${includeInactive ? "" : "WHERE is_active = 1"}
      ORDER BY name`
  );
  return rows.map(view);
}

export async function listDepartments(env, { includeInactive = false } = {}) {
  const rows = await all(
    env,
    `SELECT id, name, is_active FROM vp_departments
      ${includeInactive ? "" : "WHERE is_active = 1"}
      ORDER BY name`
  );
  return rows.map(view);
}

const TABLES = {
  branch: { table: "vp_branches", label: "branch" },
  department: { table: "vp_departments", label: "department" }
};

export async function createOrgUnit(env, kind, rawName, admin, request) {
  const spec = TABLES[kind];
  if (!spec) throw new UserError("Unknown kind.");
  const name = blankToNull(rawName);
  if (!name) throw new UserError(`Please give the ${spec.label} a name.`, { name: "Please enter a name." });
  if (name.length > 120) throw new UserError("That name is too long.", { name: "Please use 120 characters or fewer." });

  const id = uuid();
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO ${spec.table} (id, name, is_active, created_at) VALUES (?, ?, 1, ?)`
      ).bind(id, name, nowISO()),
      auditStatement(env, {
        actor: { kind: "admin", name: admin.name, request },
        action: `${kind}.created`,
        entityType: kind,
        entityId: id,
        summary: `${admin.name} added the ${spec.label} "${name}"`,
        after: { name }
      })
    ]);
  } catch (err) {
    if (isUniqueViolation(err)) {
      // It may exist but be switched off, which is the common case: somebody
      // is trying to add back a department that was retired.
      const row = await first(env, `SELECT id, name, is_active FROM ${spec.table} WHERE name = ?`, name);
      if (row && !row.is_active) {
        throw new UserError(
          `There is already a ${spec.label} called "${name}", but it is switched off. Turn it back on instead of adding it again.`,
          { name: "This name is already in use." }
        );
      }
      throw new UserError(`There is already a ${spec.label} called "${name}".`, { name: "This name is already in use." });
    }
    throw err;
  }
  return { id, name, isActive: true };
}

export async function renameOrgUnit(env, kind, id, rawName, admin, request) {
  const spec = TABLES[kind];
  if (!spec) throw new UserError("Unknown kind.");
  const name = blankToNull(rawName);
  if (!name) throw new UserError(`Please give the ${spec.label} a name.`, { name: "Please enter a name." });

  const row = await first(env, `SELECT id, name, is_active FROM ${spec.table} WHERE id = ?`, id);
  if (!row) throw new NotFoundError(`That ${spec.label} no longer exists.`);
  if (row.name === name) return view(row);

  try {
    await env.DB.batch([
      env.DB.prepare(`UPDATE ${spec.table} SET name = ? WHERE id = ?`).bind(name, id),
      auditStatement(env, {
        actor: { kind: "admin", name: admin.name, request },
        action: `${kind}.renamed`,
        entityType: kind,
        entityId: id,
        summary: `${admin.name} renamed the ${spec.label} "${row.name}" to "${name}"`,
        before: { name: row.name },
        after: { name }
      })
    ]);
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new UserError(`There is already a ${spec.label} called "${name}".`, { name: "This name is already in use." });
    }
    throw err;
  }
  return { id, name, isActive: !!row.is_active };
}

/**
 * Switch a branch or department on or off.
 *
 * Never a delete: requests, ledger lines and two years of reports point at
 * this id. Switching it off takes it out of the form's list and leaves the
 * history intact.
 */
export async function setOrgUnitActive(env, kind, id, isActive, admin, request) {
  const spec = TABLES[kind];
  if (!spec) throw new UserError("Unknown kind.");
  const row = await first(env, `SELECT id, name, is_active FROM ${spec.table} WHERE id = ?`, id);
  if (!row) throw new NotFoundError(`That ${spec.label} no longer exists.`);

  const next = isActive ? 1 : 0;
  if (Number(row.is_active) === next) return view(row);

  if (!next) {
    const inUse = await first(
      env,
      `SELECT COUNT(*) AS n FROM vp_requests
        WHERE ${kind === "branch" ? "branch_id" : "department_id"} = ?
          AND status IN ('SUBMITTED','UNDER_REVIEW','INFORMATION_REQUIRED','APPROVED','PARTIALLY_PAID')`,
      id
    );
    if (Number(inUse.n) > 0) {
      throw new UserError(
        `"${row.name}" still has ${inUse.n} request${Number(inUse.n) === 1 ? "" : "s"} in progress. ` +
        `Finish or cancel ${Number(inUse.n) === 1 ? "it" : "them"} before switching the ${spec.label} off.`
      );
    }
  }

  await env.DB.batch([
    env.DB.prepare(`UPDATE ${spec.table} SET is_active = ? WHERE id = ?`).bind(next, id),
    auditStatement(env, {
      actor: { kind: "admin", name: admin.name, request },
      action: `${kind}.${next ? "enabled" : "disabled"}`,
      entityType: kind,
      entityId: id,
      summary: `${admin.name} switched the ${spec.label} "${row.name}" ${next ? "on" : "off"}`,
      before: { isActive: !!row.is_active },
      after: { isActive: !!next }
    })
  ]);
  return { id, name: row.name, isActive: !!next };
}

/** Counts for the admin's branches and departments screen. */
export async function orgUsage(env) {
  const [branches, departments] = await Promise.all([
    all(
      env,
      `SELECT b.id, b.name, b.is_active,
              (SELECT COUNT(*) FROM vp_requests r WHERE r.branch_id = b.id AND r.status <> 'DRAFT') AS requests
         FROM vp_branches b ORDER BY b.name`
    ),
    all(
      env,
      `SELECT d.id, d.name, d.is_active,
              (SELECT COUNT(*) FROM vp_requests r WHERE r.department_id = d.id AND r.status <> 'DRAFT') AS requests
         FROM vp_departments d ORDER BY d.name`
    )
  ]);
  const shape = (rows) => rows.map((r) => ({ ...view(r), requests: Number(r.requests) }));
  return { branches: shape(branches), departments: shape(departments) };
}
