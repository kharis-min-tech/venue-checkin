/**
 * The database's own guarantees.
 *
 * Everything here is enforced by SQLite itself — CHECK constraints, partial
 * unique indexes and BEFORE triggers that RAISE(ABORT) — not by the code in
 * src/vp. That distinction is the point of these tests: the service layer is
 * the only thing that *should* write to these tables, but it is not the only
 * thing that *could*. A migration run by hand, a future endpoint, a
 * well-meant fix in the D1 console — none of them can quietly rewrite the
 * financial record while these hold.
 *
 * If one of these ever fails, the audit log stops being evidence.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { resetDatabase, resetOrgCounter, seedOrg } from "./helpers.js";
import { uuid } from "../src/vp/db.js";
import { nowISO } from "../src/util.js";
import { newAccessToken } from "../src/vp/tokens.js";

/** Expect a write to be refused by the database, with the reason given. */
async function refused(promise, pattern) {
  let error = null;
  try {
    await promise;
  } catch (err) {
    error = err;
  }
  expect(error, "the database should have refused this write").not.toBeNull();
  if (pattern) expect(error.message).toMatch(pattern);
  return error;
}

const run = (sql, ...binds) => env.DB.prepare(sql).bind(...binds).run();

let org;
let refCounter = 0;

/** A submitted request with money on it, ready to be tampered with. */
async function seedRequest({
  status = "APPROVED", requested = 100000, approved = 90000, paid = 0, reference
} = {}) {
  const id = uuid();
  const at = nowISO();
  refCounter++;
  await run(
    `INSERT INTO vp_requests
       (id, reference, access_token, status, first_name, last_name, email,
        branch_id, venue_id, invoice_number, invoice_date, due_date, currency_code,
        invoice_total_pence, requested_pence, approved_pence, paid_pence,
        submitted_at, approved_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'Test', 'Requestor', 'test@example.org', ?, ?, ?, '2026-01-01', '2026-02-01',
             'GBP', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    reference || `VPR-2026-${String(refCounter).padStart(5, "0")}`,
    newAccessToken(), status, org.branchId, org.venueId, `INV-${refCounter}`,
    Math.max(requested, approved || 0), requested, approved, paid,
    at, approved === null ? null : at, at, at
  );
  return id;
}

beforeEach(async () => {
  await resetDatabase();
  resetOrgCounter();
  org = await seedOrg();
  refCounter = 0;
});

// ───────────────────────── the audit log ─────────────────────────

describe("the audit log is append-only", () => {
  async function seedEntry() {
    const id = uuid();
    await run(
      `INSERT INTO vp_audit_log (id, actor_kind, actor_name, action, entity_type, entity_id, summary, created_at)
       VALUES (?, 'admin', 'Ada Finance', 'request.approved', 'payment_request', ?, 'Ada approved VPR-2026-00001', ?)`,
      id, uuid(), nowISO()
    );
    return id;
  }

  it("refuses an update to an entry", async () => {
    const id = await seedEntry();
    await refused(
      run(`UPDATE vp_audit_log SET summary = 'Somebody else approved it' WHERE id = ?`, id),
      /append-only|audit/i
    );
    const row = await env.DB.prepare(`SELECT summary FROM vp_audit_log WHERE id = ?`).bind(id).first();
    expect(row.summary).toBe("Ada approved VPR-2026-00001");
  });

  it("refuses a delete", async () => {
    const id = await seedEntry();
    await refused(run(`DELETE FROM vp_audit_log WHERE id = ?`, id), /append-only|audit/i);
    const still = await env.DB.prepare(`SELECT COUNT(*) AS n FROM vp_audit_log WHERE id = ?`).bind(id).first();
    expect(Number(still.n)).toBe(1);
  });

  it("refuses to wipe the whole log", async () => {
    await seedEntry();
    await seedEntry();
    await refused(run(`DELETE FROM vp_audit_log`), /append-only|audit/i);
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM vp_audit_log`).first();
    expect(Number(count.n)).toBe(2);
  });
});

// ───────────────────────── payments and the ledger ─────────────────────────

describe("payments and the ledger are append-only", () => {
  async function seedPayment(requestId, amount = 40000) {
    const id = uuid();
    // vp_payments_require_handover refuses a payment against a request the
    // venues team still hold. These tests are about the append-only rules, not
    // the handover, so the request is marked as handed over first.
    await run(`UPDATE vp_requests SET sent_to_office_at = ?, sent_to_office_by = ?
            WHERE id = ? AND sent_to_office_at IS NULL`, nowISO(), "Ada Finance", requestId);
    await run(
      `INSERT INTO vp_payments
         (id, request_id, kind, amount_pence, currency_code, payment_date, method,
          transaction_reference, recorded_by, recorded_at, idempotency_key)
       VALUES (?, ?, 'PAYMENT', ?, 'GBP', '2026-01-20', 'BANK_TRANSFER', 'FT123456', 'Ada Finance', ?, ?)`,
      id, requestId, amount, nowISO(), uuid()
    );
    return id;
  }

  it("refuses to change the amount of a recorded payment", async () => {
    const requestId = await seedRequest();
    const paymentId = await seedPayment(requestId);
    await refused(
      run(`UPDATE vp_payments SET amount_pence = 1 WHERE id = ?`, paymentId),
      /append-only|payment/i
    );
    const row = await env.DB.prepare(`SELECT amount_pence FROM vp_payments WHERE id = ?`).bind(paymentId).first();
    expect(Number(row.amount_pence)).toBe(40000);
  });

  it("refuses to delete a payment", async () => {
    const requestId = await seedRequest();
    const paymentId = await seedPayment(requestId);
    await refused(run(`DELETE FROM vp_payments WHERE id = ?`, paymentId), /append-only|payment/i);
  });

  it("refuses to change or delete a ledger line", async () => {
    const requestId = await seedRequest();
    const id = uuid();
    await run(
      `INSERT INTO vp_ledger (id, type, request_id, branch_id, venue_id, currency_code,
                              amount_pence, effective_date, occurred_at, actor_name)
       VALUES (?, 'APPROVED', ?, ?, ?, 'GBP', 90000, '2026-01-10', ?, 'Ada Finance')`,
      id, requestId, org.branchId, org.venueId, nowISO()
    );
    await refused(run(`UPDATE vp_ledger SET amount_pence = 0 WHERE id = ?`, id), /append-only|ledger/i);
    await refused(run(`DELETE FROM vp_ledger WHERE id = ?`, id), /append-only|ledger/i);

    const row = await env.DB.prepare(`SELECT amount_pence FROM vp_ledger WHERE id = ?`).bind(id).first();
    expect(Number(row.amount_pence)).toBe(90000);
  });

  it("refuses two payments sharing an idempotency key", async () => {
    const requestId = await seedRequest();
    await run(`UPDATE vp_requests SET sent_to_office_at = ?, sent_to_office_by = ? WHERE id = ?`,
      nowISO(), "Ada Finance", requestId);
    const key = uuid();
    const insert = (id) =>
      run(
        `INSERT INTO vp_payments
           (id, request_id, kind, amount_pence, currency_code, payment_date, method,
            transaction_reference, recorded_by, recorded_at, idempotency_key)
         VALUES (?, ?, 'PAYMENT', 10000, 'GBP', '2026-01-20', 'BANK_TRANSFER', 'FT1', 'Ada', ?, ?)`,
        id, requestId, nowISO(), key
      );
    await insert(uuid());
    // The same form submitted twice -- a double-click, or a retry after a
    // timeout -- must not pay the venue twice.
    await refused(insert(uuid()), /UNIQUE|idempotency/i);
  });
});

// ───────────────────────── references ─────────────────────────

describe("references", () => {
  it("are permanent once given", async () => {
    const id = await seedRequest({ reference: "VPR-2026-00042" });
    await refused(
      run(`UPDATE vp_requests SET reference = 'VPR-2026-00099' WHERE id = ?`, id),
      /reference/i
    );
    await refused(run(`UPDATE vp_requests SET reference = NULL WHERE id = ?`, id), /reference/i);

    const row = await env.DB.prepare(`SELECT reference FROM vp_requests WHERE id = ?`).bind(id).first();
    expect(row.reference).toBe("VPR-2026-00042");
  });

  it("must look like VPR-YYYY-NNNNN", async () => {
    for (const bad of ["VPR-26-00001", "vpr-2026-00001", "VPR-2026-ABCDE", "VPR-2026", "REQ-2026-00001"]) {
      await refused(seedRequest({ reference: bad }), /CHECK/i);
    }
    // And a good one is accepted, including more than five digits, so the
    // hundred-thousandth request of a year is not an outage.
    await expect(seedRequest({ reference: "VPR-2026-00001" })).resolves.toBeTruthy();
    await expect(seedRequest({ reference: "VPR-2026-123456" })).resolves.toBeTruthy();
  });

  it("are unique" , async () => {
    await seedRequest({ reference: "VPR-2026-00007" });
    await refused(seedRequest({ reference: "VPR-2026-00007" }), /UNIQUE/i);
  });
});

// ───────────────────────── the money ladder ─────────────────────────

describe("the money ladder holds at the database level", () => {
  it("refuses an approval above the amount requested", async () => {
    await refused(seedRequest({ requested: 50000, approved: 60000 }), /CHECK/i);
  });

  it("refuses a request above the invoice total", async () => {
    await refused(
      run(
        `INSERT INTO vp_requests
           (id, reference, access_token, status, invoice_total_pence, requested_pence, created_at, updated_at)
         VALUES (?, 'VPR-2026-00500', ?, 'SUBMITTED', 10000, 20000, ?, ?)`,
        uuid(), newAccessToken(), nowISO(), nowISO()
      ),
      /CHECK/i
    );
  });

  it("refuses paid above approved, however it's written", async () => {
    const id = await seedRequest({ requested: 100000, approved: 90000, paid: 0 });
    await refused(run(`UPDATE vp_requests SET paid_pence = 90001 WHERE id = ?`, id), /CHECK/i);
    // Exactly the approved amount is fine; a penny more is not.
    await expect(run(`UPDATE vp_requests SET paid_pence = 90000, status = 'PAID' WHERE id = ?`, id))
      .resolves.toBeTruthy();
  });

  it("refuses money paid against nothing approved", async () => {
    await refused(
      run(
        `INSERT INTO vp_requests
           (id, reference, access_token, status, requested_pence, approved_pence, paid_pence, created_at, updated_at)
         VALUES (?, 'VPR-2026-00600', ?, 'SUBMITTED', 50000, NULL, 10000, ?, ?)`,
        uuid(), newAccessToken(), nowISO(), nowISO()
      ),
      /CHECK/i
    );
  });

  it("lets a draft hold a half-finished form, but still never paid money", async () => {
    const id = uuid();
    const at = nowISO();
    // A draft is exempt from the two cross-field rungs: somebody typing the
    // invoice total before the amount they're asking for must not be blocked.
    await expect(
      run(
        `INSERT INTO vp_requests
           (id, access_token, status, invoice_total_pence, requested_pence, created_at, updated_at)
         VALUES (?, ?, 'DRAFT', 10000, 20000, ?, ?)`,
        id, newAccessToken(), at, at
      )
    ).resolves.toBeTruthy();

    // Never exempt: a payment can only exist against an approved amount.
    await refused(run(`UPDATE vp_requests SET paid_pence = 100 WHERE id = ?`, id), /CHECK/i);
  });

  it("refuses negative money", async () => {
    await refused(seedRequest({ requested: -100, approved: null }), /CHECK/i);
  });
});

// ───────────────────────── the state machine ─────────────────────────

describe("the status workflow is enforced by the database", () => {
  const transition = (id, to) => run(`UPDATE vp_requests SET status = ? WHERE id = ?`, to, id);

  it("refuses a jump from submitted straight to paid", async () => {
    const id = await seedRequest({ status: "SUBMITTED", approved: null, paid: 0 });
    await refused(transition(id, "PAID"), /status|transition/i);
  });

  it("refuses to take a rejected request back", async () => {
    const id = await seedRequest({ status: "SUBMITTED", approved: null });
    await transition(id, "UNDER_REVIEW");
    await run(`UPDATE vp_requests SET status = 'REJECTED', rejection_reason = 'No' WHERE id = ?`, id);
    for (const to of ["SUBMITTED", "UNDER_REVIEW", "APPROVED", "PAID"]) {
      await refused(transition(id, to), /status|transition|final/i);
    }
  });

  it("refuses to reopen a cancelled request", async () => {
    const id = await seedRequest({ status: "SUBMITTED", approved: null });
    await run(`UPDATE vp_requests SET status = 'CANCELLED', cancellation_reason = 'Fell through' WHERE id = ?`, id);
    await refused(transition(id, "APPROVED"), /status|transition|final/i);
  });

  it("refuses to turn a submitted request back into a draft", async () => {
    const id = await seedRequest({ status: "SUBMITTED", approved: null });
    await refused(transition(id, "DRAFT"), /draft|status|transition/i);
  });

  it("allows the transitions the real workflow needs", async () => {
    const id = await seedRequest({ status: "SUBMITTED", approved: null, paid: 0 });
    await expect(transition(id, "UNDER_REVIEW")).resolves.toBeTruthy();
    await expect(transition(id, "INFORMATION_REQUIRED")).resolves.toBeTruthy();
    await expect(transition(id, "UNDER_REVIEW")).resolves.toBeTruthy();
    await expect(
      run(`UPDATE vp_requests SET status = 'APPROVED', approved_pence = 90000 WHERE id = ?`, id)
    ).resolves.toBeTruthy();
    await expect(
      run(`UPDATE vp_requests SET status = 'PARTIALLY_PAID', paid_pence = 40000 WHERE id = ?`, id)
    ).resolves.toBeTruthy();

    // A booking that falls through after a deposit: cancellable from
    // part-paid, which the first version of the trigger wrongly refused.
    await expect(
      run(`UPDATE vp_requests SET status = 'CANCELLED', cancellation_reason = 'Venue closed' WHERE id = ?`, id)
    ).resolves.toBeTruthy();
  });

  it("allows a fully reversed payment to leave the request approved again", async () => {
    const id = await seedRequest({ status: "APPROVED", approved: 90000 });
    await run(`UPDATE vp_requests SET status = 'PARTIALLY_PAID', paid_pence = 40000 WHERE id = ?`, id);
    await run(`UPDATE vp_requests SET status = 'PAID', paid_pence = 90000 WHERE id = ?`, id);
    // The correction path: PAID back to PARTIALLY_PAID, and on to APPROVED
    // when every penny has been reversed.
    await expect(
      run(`UPDATE vp_requests SET status = 'PARTIALLY_PAID', paid_pence = 40000 WHERE id = ?`, id)
    ).resolves.toBeTruthy();
    await expect(
      run(`UPDATE vp_requests SET status = 'APPROVED', paid_pence = 0 WHERE id = ?`, id)
    ).resolves.toBeTruthy();
  });
});

// ───────────────────────── deleting requests ─────────────────────────

describe("submitted requests can't be deleted", () => {
  it("refuses the delete whatever the status", async () => {
    for (const status of ["SUBMITTED", "UNDER_REVIEW", "APPROVED", "PAID", "REJECTED", "CANCELLED"]) {
      const id = await seedRequest({
        status,
        approved: ["APPROVED", "PAID"].includes(status) ? 90000 : null,
        paid: status === "PAID" ? 90000 : 0
      });
      await refused(run(`DELETE FROM vp_requests WHERE id = ?`, id), /delete|submitted/i);
    }
  });

  it("lets an abandoned draft go", async () => {
    const id = uuid();
    const at = nowISO();
    await run(
      `INSERT INTO vp_requests (id, access_token, status, created_at, updated_at) VALUES (?, ?, 'DRAFT', ?, ?)`,
      id, newAccessToken(), at, at
    );
    // Drafts are deletable: nobody has committed to anything, and a form
    // somebody opened and walked away from should not be kept for ever.
    await expect(run(`DELETE FROM vp_requests WHERE id = ?`, id)).resolves.toBeTruthy();
  });
});

// ───────────────────────── the venue register ─────────────────────────

describe("the venue register", () => {
  const insertVenue = (name, postcode, status = "ACTIVE", mergedInto = null) =>
    run(
      `INSERT INTO vp_venues
         (id, name, normalized_name, address_line1, town_city, postcode, normalized_postcode,
          country_code, status, merged_into_id, created_at, updated_at)
       VALUES (?, ?, ?, '1 Road', 'London', ?, ?, 'GB', ?, ?, ?, ?)`,
      uuid(), name, name.toLowerCase(), postcode, postcode.replace(/\s/g, ""),
      status, mergedInto, nowISO(), nowISO()
    );

  it("refuses two active venues with the same name and postcode", async () => {
    await insertVenue("Hall A", "SE1 1AA");
    await refused(insertVenue("Hall A", "SE1 1AA"), /UNIQUE/i);
  });

  it("allows the same name at a different postcode", async () => {
    await insertVenue("Community Hall", "SE1 1AA");
    // Two genuinely different places often share a name.
    await expect(insertVenue("Community Hall", "BR1 1BB")).resolves.toBeTruthy();
  });

  it("lets a merged duplicate keep sitting beside the venue it merged into", async () => {
    await insertVenue("Hall B", "SE2 2BB");
    const survivor = await env.DB.prepare(`SELECT id FROM vp_venues WHERE name = 'Hall B'`).first();
    // The unique index excludes MERGED rows, so the old row can stay for the
    // ledger lines that still point at it.
    await expect(insertVenue("Hall B", "SE2 2BB", "MERGED", survivor.id)).resolves.toBeTruthy();
  });
});

// ───────────────────────── the outbox ─────────────────────────

describe("the email outbox", () => {
  it("refuses a second email for the same event", async () => {
    const insert = () =>
      run(
        `INSERT INTO vp_outbox
           (id, event_key, template, to_email, subject, payload, status, next_attempt_at, created_at, updated_at)
         VALUES (?, 'submitted:abc', 'requestor_submitted', 'test@example.org',
                 'We have your request', '{}', 'PENDING', ?, ?, ?)`,
        uuid(), nowISO(), nowISO(), nowISO()
      );
    await insert();
    // Exactly-once queueing: a retried batch must not email the requestor
    // about the same submission twice.
    await refused(insert(), /UNIQUE|event_key/i);
  });
});
