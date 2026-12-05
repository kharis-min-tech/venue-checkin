/**
 * The venue register. Ported from the reference's src/lib/services/venues.ts.
 *
 * Anyone filling in the form can add a venue, so the register's job is to stop
 * the same hall being entered five different ways. Three things do that:
 *
 *  1. An exact identity (normalised name + postcode + country) is unique in the
 *     database — a partial unique index that ignores merged rows. Two people
 *     adding the same venue at the same instant can't both win: the loser gets
 *     the winner's row back.
 *  2. Near matches are found with trigram similarity (src/vp/normalize.js, in
 *     place of Postgres pg_trgm) and the person is asked before a second record
 *     is created.
 *  3. Duplicates that slipped through are merged. A merge never rewrites
 *     history: the merged record stays, pointing at its replacement, so the
 *     immutable ledger keeps the venue id it was written with and reports still
 *     roll the spend up to the surviving venue.
 */
import { nowISO } from "../util.js";
import { all, first, guarded, inList, runBatch, uuid } from "./db.js";
import { auditStatement } from "./audit.js";
import { likePattern, normalizePostcode, normalizeVenueName, similarity } from "./normalize.js";
import { countryName } from "./countries.js";
import { NotFoundError, UserError, isUniqueViolation } from "./errors.js";

const SELECT_VENUE = `
  SELECT id, name, normalized_name, address_line1, address_line2, town_city, county_region,
         postcode, normalized_postcode, country_code, contact_name, contact_email, contact_phone,
         website, notes, status, merged_into_id, created_by, created_at, updated_at
    FROM vp_venues`;

export function venueView(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    addressLine1: row.address_line1,
    addressLine2: row.address_line2 || "",
    townCity: row.town_city,
    countyRegion: row.county_region || "",
    postcode: row.postcode || "",
    countryCode: row.country_code,
    countryName: countryName(row.country_code),
    contactName: row.contact_name || "",
    contactEmail: row.contact_email || "",
    contactPhone: row.contact_phone || "",
    website: row.website || "",
    notes: row.notes || "",
    status: row.status,
    mergedIntoId: row.merged_into_id || null,
    oneLine: [row.name, row.town_city, row.postcode].filter(Boolean).join(", "),
    createdAt: row.created_at
  };
}

export async function getVenue(env, id) {
  return first(env, `${SELECT_VENUE} WHERE id = ?`, id);
}

/**
 * Follow a merge chain to the surviving venue. SQLite has no user-defined
 * functions, so the reference's kvp_venue_root() is done here instead.
 */
export async function resolveVenueRoot(env, id, seen = new Set()) {
  let current = id;
  while (current && !seen.has(current)) {
    seen.add(current);
    const row = await first(env, `SELECT merged_into_id FROM vp_venues WHERE id = ?`, current);
    if (!row || !row.merged_into_id) return current;
    current = row.merged_into_id;
  }
  return current;
}

/** id -> surviving id, for every merged venue. Used when the ledger loads. */
export async function venueRootMap(env) {
  const rows = await all(env, `SELECT id, merged_into_id FROM vp_venues WHERE merged_into_id IS NOT NULL`);
  const direct = new Map(rows.map((r) => [r.id, r.merged_into_id]));
  const map = new Map();
  for (const id of direct.keys()) {
    let current = id;
    const seen = new Set([id]);
    while (direct.has(current) && !seen.has(direct.get(current))) {
      current = direct.get(current);
      seen.add(current);
    }
    map.set(id, current);
  }
  return map;
}

/**
 * Type-ahead search. SQL narrows with a normalised LIKE over names and
 * aliases; JS ranks what comes back, so a slight misspelling still finds the
 * venue without pg_trgm.
 */
export async function searchVenues(env, query, { limit = 12, includeArchived = false } = {}) {
  const q = String(query || "").trim();
  const norm = normalizeVenueName(q);
  const statuses = includeArchived ? "('ACTIVE','ARCHIVED')" : "('ACTIVE')";

  if (!norm) {
    const rows = await all(env, `${SELECT_VENUE} WHERE status IN ${statuses} ORDER BY name LIMIT ?`, limit);
    return rows.map((r) => ({ ...venueView(r), score: 0 }));
  }

  const rows = await all(
    env,
    `${SELECT_VENUE}
      WHERE status IN ${statuses}
        AND (normalized_name LIKE ? ESCAPE '\\'
             OR normalized_postcode LIKE ? ESCAPE '\\'
             OR town_city LIKE ? ESCAPE '\\'
             OR id IN (SELECT venue_id FROM vp_venue_aliases WHERE normalized_alias LIKE ? ESCAPE '\\'))
      LIMIT 200`,
    likePattern(norm), likePattern(normalizePostcode(q)) || "%", likePattern(q), likePattern(norm)
  );

  // Nothing matched a substring — fall back to scoring every venue, which is
  // what catches a transposed letter. The register is small enough for this.
  let candidates = rows;
  if (!candidates.length) {
    candidates = await all(env, `${SELECT_VENUE} WHERE status IN ${statuses} LIMIT 2000`);
  }

  const aliasesById = await aliasMap(env, candidates.map((c) => c.id));
  return candidates
    .map((row) => {
      const names = [row.normalized_name, ...(aliasesById.get(row.id) || []).map((a) => a.normalized_alias)];
      const score = Math.max(...names.map((n) => similarity(norm, n)));
      return { ...venueView(row), score };
    })
    .filter((v) => v.score >= 0.2 || v.oneLine.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);
}

async function aliasMap(env, ids) {
  const map = new Map();
  if (!ids.length) return map;
  const { sql, binds } = inList(ids);
  for (const row of await all(env, `SELECT id, venue_id, alias, normalized_alias FROM vp_venue_aliases WHERE venue_id IN (${sql})`, ...binds)) {
    if (!map.has(row.venue_id)) map.set(row.venue_id, []);
    map.get(row.venue_id).push(row);
  }
  return map;
}

export async function getAliases(env, venueId) {
  return all(env, `SELECT id, alias, created_at FROM vp_venue_aliases WHERE venue_id = ? ORDER BY alias`, venueId);
}

/**
 * Venues that look like the one being added. `exact` is the identity match the
 * unique index would refuse; `similar` are the ones worth asking about.
 */
export async function findSimilarVenues(env, data, threshold = 0.45) {
  const norm = normalizeVenueName(data.name);
  const postcode = normalizePostcode(data.postcode);

  const exact = await first(
    env,
    `${SELECT_VENUE}
      WHERE normalized_name = ? AND normalized_postcode = ? AND country_code = ? AND status <> 'MERGED'`,
    norm, postcode, data.countryCode
  );

  const rows = await all(
    env,
    `${SELECT_VENUE} WHERE status <> 'MERGED' AND country_code = ? LIMIT 2000`,
    data.countryCode
  );
  const aliasesById = await aliasMap(env, rows.map((r) => r.id));

  const similar = rows
    .filter((r) => !exact || r.id !== exact.id)
    .map((row) => {
      const names = [row.normalized_name, ...(aliasesById.get(row.id) || []).map((a) => a.normalized_alias)];
      let score = Math.max(...names.map((n) => similarity(norm, n)));
      // The same postcode is strong evidence on its own; a different one is
      // mild evidence against, so a chain of identically named halls in
      // different towns isn't flagged.
      if (postcode && row.normalized_postcode === postcode) score = Math.max(score, 0.6);
      else if (postcode && row.normalized_postcode) score -= 0.1;
      return { ...venueView(row), score: Math.round(Math.max(0, score) * 100) / 100 };
    })
    .filter((v) => v.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);

  return { exact: exact ? venueView(exact) : null, similar };
}

/**
 * Add a venue.
 *   { status: "created",   venue }      a new record
 *   { status: "existing",  venue }      an exact identity match, so that one is used
 *   { status: "duplicates", similar }   near matches — ask, then call again with confirmNew
 */
export async function createVenue(env, data, actor, { confirmNew = false, threshold = 0.45 } = {}) {
  const { exact, similar } = await findSimilarVenues(env, data, threshold);
  if (exact) return { status: "existing", venue: exact };
  if (similar.length && !confirmNew) return { status: "duplicates", similar };

  const id = uuid();
  const at = nowISO();
  const normalizedName = normalizeVenueName(data.name);
  const normalizedPostcode = normalizePostcode(data.postcode);

  try {
    await runBatch(env, [
      guarded(
        env.DB.prepare(
          `INSERT INTO vp_venues
             (id, name, normalized_name, address_line1, address_line2, town_city, county_region,
              postcode, normalized_postcode, country_code, contact_name, contact_email, contact_phone,
              website, notes, status, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`
        ).bind(
          id, data.name, normalizedName, data.addressLine1, data.addressLine2 || null,
          data.townCity, data.countyRegion || null, data.postcode || null, normalizedPostcode,
          data.countryCode, data.contactName || null, data.contactEmail || null,
          data.contactPhone || null, data.website || null, data.notes || null,
          actor.name || actor.email || "Online form", at, at
        ),
        "That venue has just been added by someone else."
      ),
      auditStatement(env, {
        actor, action: "venue.created", entityType: "venue", entityId: id,
        summary: `Added venue “${data.name}”`, after: { name: data.name, townCity: data.townCity, postcode: data.postcode }
      })
    ]);
  } catch (err) {
    // Someone added the identical venue a moment ago — use theirs. The unique
    // index is what makes this safe without a lock.
    if (isUniqueViolation(err)) {
      const existing = await first(
        env,
        `${SELECT_VENUE} WHERE normalized_name = ? AND normalized_postcode = ? AND country_code = ? AND status <> 'MERGED'`,
        normalizedName, normalizedPostcode, data.countryCode
      );
      if (existing) return { status: "existing", venue: venueView(existing) };
    }
    throw err;
  }

  return { status: "created", venue: venueView(await getVenue(env, id)) };
}

/** Edit a venue's details (admin only). Keeps the record, never creates one. */
export async function updateVenue(env, id, data, admin) {
  const before = await getVenue(env, id);
  if (!before) throw new NotFoundError("That venue no longer exists.");
  if (before.status === "MERGED") throw new UserError("That venue has been merged into another one, so it can't be edited.");

  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_venues
            SET name = ?, normalized_name = ?, address_line1 = ?, address_line2 = ?, town_city = ?,
                county_region = ?, postcode = ?, normalized_postcode = ?, country_code = ?,
                contact_name = ?, contact_email = ?, contact_phone = ?, website = ?, notes = ?, updated_at = ?
          WHERE id = ? AND status <> 'MERGED'`
      ).bind(
        data.name, normalizeVenueName(data.name), data.addressLine1, data.addressLine2 || null,
        data.townCity, data.countyRegion || null, data.postcode || null, normalizePostcode(data.postcode),
        data.countryCode, data.contactName || null, data.contactEmail || null, data.contactPhone || null,
        data.website || null, data.notes || null, nowISO(), id
      ),
      "That venue has just been changed by someone else. Please reload and try again."
    ),
    auditStatement(env, {
      actor: admin, action: "venue.updated", entityType: "venue", entityId: id,
      summary: `Updated venue “${data.name}”`,
      before: venueView(before), after: { ...data }
    })
  ]);
  return venueView(await getVenue(env, id));
}

/**
 * Merge `sourceId` into `targetId`. The source record is kept and marked
 * MERGED so nothing that referenced it dangles, its name becomes an alias of
 * the target so the old spelling still finds the right venue, and new requests
 * can only choose the survivor.
 */
export async function mergeVenues(env, sourceId, targetId, admin) {
  if (sourceId === targetId) throw new UserError("Choose two different venues.");
  const source = await getVenue(env, sourceId);
  const target = await getVenue(env, targetId);
  if (!source || !target) throw new NotFoundError("One of those venues no longer exists.");
  if (source.status === "MERGED") throw new UserError(`“${source.name}” has already been merged.`);
  if (target.status === "MERGED") throw new UserError(`“${target.name}” has itself been merged into another venue. Merge into that one instead.`);
  if ((await resolveVenueRoot(env, targetId)) === sourceId) {
    throw new UserError("That would merge the two venues into each other.");
  }

  const at = nowISO();
  await runBatch(env, [
    guarded(
      env.DB.prepare(
        `UPDATE vp_venues SET status = 'MERGED', merged_into_id = ?, updated_at = ?
          WHERE id = ? AND status <> 'MERGED' AND id <> ?`
      ).bind(targetId, at, sourceId, targetId),
      "That venue has just been merged by someone else."
    ),
    // The old name keeps finding the venue.
    env.DB.prepare(
      `INSERT INTO vp_venue_aliases (id, venue_id, alias, normalized_alias, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (venue_id, normalized_alias) DO NOTHING`
    ).bind(uuid(), targetId, source.name, source.normalized_name, at),
    // …and so do any aliases the merged record had collected.
    env.DB.prepare(
      `INSERT INTO vp_venue_aliases (id, venue_id, alias, normalized_alias, created_at)
       SELECT lower(hex(randomblob(16))), ?, alias, normalized_alias, ?
         FROM vp_venue_aliases WHERE venue_id = ?
       ON CONFLICT (venue_id, normalized_alias) DO NOTHING`
    ).bind(targetId, at, sourceId),
    env.DB.prepare(`DELETE FROM vp_venue_aliases WHERE venue_id = ?`).bind(sourceId),
    auditStatement(env, {
      actor: admin, action: "venue.merged", entityType: "venue", entityId: sourceId,
      summary: `Merged venue “${source.name}” into “${target.name}”`,
      before: { id: sourceId, name: source.name }, after: { id: targetId, name: target.name }
    })
  ]);

  const moved = await first(
    env,
    `SELECT COUNT(*) AS v FROM vp_requests WHERE venue_id = ?`, sourceId
  );
  return { venue: venueView(await getVenue(env, targetId)), requestsAffected: Number(moved.v) };
}

export async function setVenueStatus(env, id, status, admin) {
  const before = await getVenue(env, id);
  if (!before) throw new NotFoundError("That venue no longer exists.");
  if (before.status === "MERGED") throw new UserError("That venue has been merged into another one.");
  if (status === "ARCHIVED") {
    const open = await first(
      env,
      `SELECT COUNT(*) AS v FROM vp_requests
        WHERE venue_id = ? AND status IN ('SUBMITTED','UNDER_REVIEW','INFORMATION_REQUIRED','APPROVED','PARTIALLY_PAID')`,
      id
    );
    if (Number(open.v) > 0) {
      throw new UserError(`“${before.name}” still has ${open.v} open request${Number(open.v) === 1 ? "" : "s"}. Finish or cancel those first.`);
    }
  }

  await runBatch(env, [
    guarded(
      env.DB.prepare(`UPDATE vp_venues SET status = ?, updated_at = ? WHERE id = ? AND status <> 'MERGED' AND status <> ?`)
        .bind(status, nowISO(), id, status),
      "That venue has just been changed by someone else."
    ),
    auditStatement(env, {
      actor: admin, action: status === "ARCHIVED" ? "venue.archived" : "venue.restored",
      entityType: "venue", entityId: id,
      summary: `${status === "ARCHIVED" ? "Archived" : "Restored"} venue “${before.name}”`
    })
  ]);
  return venueView(await getVenue(env, id));
}

export async function addAlias(env, venueId, alias, admin) {
  const venue = await getVenue(env, venueId);
  if (!venue) throw new NotFoundError("That venue no longer exists.");
  const normalized = normalizeVenueName(alias);
  if (!normalized) throw new UserError("Enter the other name this venue is known by.", { alias: "Enter a name" });
  if (normalized === venue.normalized_name) throw new UserError("That's already the venue's name.", { alias: "That's already the venue's name" });

  try {
    await runBatch(env, [
      env.DB.prepare(
        `INSERT INTO vp_venue_aliases (id, venue_id, alias, normalized_alias, created_at) VALUES (?, ?, ?, ?, ?)`
      ).bind(uuid(), venueId, alias.trim(), normalized, nowISO()),
      auditStatement(env, {
        actor: admin, action: "venue.alias_added", entityType: "venue", entityId: venueId,
        summary: `Added “${alias.trim()}” as another name for “${venue.name}”`
      })
    ]);
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserError("That name is already listed.", { alias: "That name is already listed" });
    throw err;
  }
  return getAliases(env, venueId);
}

export async function removeAlias(env, venueId, aliasId, admin) {
  const row = await first(env, `SELECT alias FROM vp_venue_aliases WHERE id = ? AND venue_id = ?`, aliasId, venueId);
  if (!row) throw new NotFoundError("That name is no longer listed.");
  await runBatch(env, [
    guarded(
      env.DB.prepare(`DELETE FROM vp_venue_aliases WHERE id = ? AND venue_id = ?`).bind(aliasId, venueId),
      "That name has already been removed."
    ),
    auditStatement(env, {
      actor: admin, action: "venue.alias_removed", entityType: "venue", entityId: venueId,
      summary: `Removed the name “${row.alias}”`
    })
  ]);
  return getAliases(env, venueId);
}

/** The admin register list, with how much has been spent at each venue. */
export async function listVenues(env, { status = "ACTIVE", query = "", limit = 200 } = {}) {
  const where = [];
  const binds = [];
  if (status && status !== "ALL") {
    where.push("v.status = ?");
    binds.push(status);
  }
  if (query.trim()) {
    where.push("(v.normalized_name LIKE ? ESCAPE '\\' OR v.town_city LIKE ? ESCAPE '\\' OR v.normalized_postcode LIKE ? ESCAPE '\\')");
    binds.push(likePattern(normalizeVenueName(query)), likePattern(query.trim()), likePattern(normalizePostcode(query)));
  }
  const rows = await all(
    env,
    `SELECT v.*, 
            (SELECT COUNT(*) FROM vp_requests r WHERE r.venue_id = v.id AND r.status <> 'DRAFT') AS request_count,
            (SELECT COALESCE(SUM(amount_pence), 0) FROM vp_ledger l
              WHERE l.venue_id = v.id AND l.type IN ('PAYMENT','REVERSAL','ADJUSTMENT')) AS paid_pence,
            (SELECT COUNT(*) FROM vp_venue_aliases a WHERE a.venue_id = v.id) AS alias_count,
            (SELECT name FROM vp_venues t WHERE t.id = v.merged_into_id) AS merged_into_name
       FROM vp_venues v
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY v.name
       LIMIT ?`,
    ...binds, limit
  );
  return rows.map((r) => ({
    ...venueView(r),
    requestCount: Number(r.request_count),
    paidPence: Number(r.paid_pence),
    aliasCount: Number(r.alias_count),
    mergedIntoName: r.merged_into_name || null
  }));
}

/** Pairs of active venues that look like the same place — the admin review list. */
export async function findDuplicateVenues(env, threshold = 0.6) {
  const rows = await all(env, `${SELECT_VENUE} WHERE status = 'ACTIVE' LIMIT 2000`);
  const pairs = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (a.country_code !== b.country_code) continue;
      let score = similarity(a.normalized_name, b.normalized_name);
      const samePostcode = a.normalized_postcode && a.normalized_postcode === b.normalized_postcode;
      if (samePostcode) score = Math.max(score, 0.75);
      if (score >= threshold) {
        pairs.push({ a: venueView(a), b: venueView(b), score: Math.round(score * 100) / 100, samePostcode: !!samePostcode });
      }
    }
  }
  return pairs.sort((x, y) => y.score - x.score).slice(0, 100);
}
