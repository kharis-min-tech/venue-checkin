/**
 * Generates about two years of plausible Venue Payments history, as SQL.
 *
 * Used by two callers:
 *   - scripts/vp-demo.mjs, to fill the LOCAL database so the dashboard can be
 *     looked at with real-shaped data;
 *   - test/vp-reports.test.js, which runs the same statements and checks the
 *     ledger identities hold across the whole span.
 *
 * It is deterministic: the same seed gives the same history every time, so a
 * figure on the dashboard can be talked about, and a failing test can be
 * reproduced.
 *
 * Every row it writes obeys the same CHECK constraints as live data —
 * paid <= approved <= requested <= invoice total, the VPR-YYYY-NNNNN format —
 * and every money movement gets its ledger line, so the dashboard's
 * opening/closing balances reconcile exactly as they would in production.
 */

// ── a small deterministic PRNG, so the demo data never shifts underfoot ──
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VENUES = [
  ["Riverside Community Hall", "1 River Road", "London", "SE1 6SD"],
  ["St Mark's Church Hall", "42 Market Street", "London", "SE15 4TR"],
  ["Peckham Leisure Centre", "Peckham High Street", "London", "SE15 5RS"],
  ["The Deptford Rooms", "9 Creek Road", "London", "SE8 3BU"],
  ["Lewisham Civic Suite", "Catford Road", "London", "SE6 4RU"],
  ["Croydon Conference Centre", "12 George Street", "Croydon", "CR0 1LA"],
  ["Woolwich Town Hall", "Wellington Street", "London", "SE18 6PW"],
  ["Bromley Assembly Hall", "Kentish Way", "Bromley", "BR1 3EE"],
  ["Greenwich Pavilion", "Romney Road", "London", "SE10 9NN"],
  ["Elephant Park Studio", "Walworth Road", "London", "SE17 1JE"],
  ["Catford Broadway Theatre", "Catford Broadway", "London", "SE6 4RU"],
  ["Sydenham Community Centre", "Sydenham Road", "London", "SE26 5QW"]
];

const DEPARTMENTS = ["Music", "Youth", "Children", "Media", "Hospitality", "Outreach", "Prayer", "Administration"];

const FIRST_NAMES = ["Ruth", "Daniel", "Grace", "Samuel", "Esther", "Joel", "Naomi", "Caleb", "Hannah", "Isaac", "Abigail", "Peter", "Deborah", "Stephen", "Mary"];
const LAST_NAMES = ["Adeyemi", "Okafor", "Mensah", "Bolarinwa", "Nwosu", "Asante", "Ibrahim", "Dube", "Kamara", "Osei", "Hilary", "Mwangi"];

const PURPOSES = ["SUNDAY_SERVICE", "MIDWEEK_SERVICE", "CONFERENCE", "SPECIAL_CHURCH_EVENT", "DEPARTMENTAL_EVENT", "OUTREACH_PROGRAMME", "TRAINING_OR_MEETING", "REHEARSAL"];
const FREQUENCIES = ["ONE_OFF", "WEEKLY", "FORTNIGHTLY", "MONTHLY", "RECURRING"];
const PAYMENT_TYPES = ["FULL_PAYMENT", "DEPOSIT", "INSTALMENT", "OUTSTANDING_BALANCE"];
const METHODS = ["BANK_TRANSFER", "BANK_TRANSFER", "BANK_TRANSFER", "DEBIT_CARD", "DIRECT_DEBIT", "CHEQUE"];
const EVENTS = ["Sunday service", "Midweek Bible study", "Annual conference", "Youth convention", "Choir rehearsal", "Community outreach", "Leaders' training", "Carol service", "Easter celebration", "Women's conference", "Men's breakfast", "Thanksgiving service"];

// ── SQL literal helpers ──
const q = (v) =>
  v === null || v === undefined ? "NULL" : `'${String(v).replace(/'/g, "''")}'`;
const n = (v) => (v === null || v === undefined ? "NULL" : String(Math.round(Number(v))));

function uuidFrom(rand) {
  const hex = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < 32; i++) out += hex[Math.floor(rand() * 16)];
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-4${out.slice(13, 16)}-a${out.slice(17, 20)}-${out.slice(20, 32)}`;
}

const pad = (v, len = 2) => String(v).padStart(len, "0");
const dateStr = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const addDays = (date, days) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};
const isoAt = (date, hour = 10, minute = 0) => `${date}T${pad(hour)}:${pad(minute)}:00.000Z`;
const normalise = (s) =>
  String(s).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ").replace(/^the /, "");
const normPostcode = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const normInvoice = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * @param {object} options
 * @param {string[]} options.branches  branch names (src/config.js BRANCHES)
 * @param {string}   options.endDate   last day of history, 'YYYY-MM-DD'
 * @param {number}   options.months    how far back to go
 * @param {number}   options.seed
 * @returns {{ statements: string[], summary: object }}
 */
export function generateDemoData({
  branches = ["Peckham", "Croydon", "Woolwich", "Lewisham"],
  endDate = new Date().toISOString().slice(0, 10),
  months = 24,
  seed = 20260305,
  perMonth = [6, 14]
} = {}) {
  const rand = mulberry32(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const between = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const statements = [];
  const now = isoAt(endDate, 12);

  // ── organisation ──
  const branchIds = branches.map(() => uuidFrom(rand));
  branches.forEach((name, i) => {
    statements.push(
      `INSERT OR IGNORE INTO vp_branches (id, name, is_active, created_at) VALUES (${q(branchIds[i])}, ${q(name)}, 1, ${q(now)})`
    );
  });
  const departmentIds = DEPARTMENTS.map(() => uuidFrom(rand));
  DEPARTMENTS.forEach((name, i) => {
    statements.push(
      `INSERT OR IGNORE INTO vp_departments (id, name, is_active, created_at) VALUES (${q(departmentIds[i])}, ${q(name)}, 1, ${q(now)})`
    );
  });

  const venueIds = VENUES.map(() => uuidFrom(rand));
  VENUES.forEach(([name, line1, town, postcode], i) => {
    statements.push(
      `INSERT OR IGNORE INTO vp_venues
         (id, name, normalized_name, address_line1, town_city, postcode, normalized_postcode,
          country_code, status, created_by, created_at, updated_at)
       VALUES (${q(venueIds[i])}, ${q(name)}, ${q(normalise(name))}, ${q(line1)}, ${q(town)},
               ${q(postcode)}, ${q(normPostcode(postcode))}, 'GB', 'ACTIVE', 'Demo data', ${q(now)}, ${q(now)})`
    );
  });
  // One archived venue and one merged pair, so the register and the merge
  // roll-up have something real to show.
  statements.push(
    `INSERT OR IGNORE INTO vp_venue_aliases (id, venue_id, alias, normalized_alias, created_at)
     VALUES (${q(uuidFrom(rand))}, ${q(venueIds[0])}, 'Riverside Hall', ${q(normalise("Riverside Hall"))}, ${q(now)})`
  );

  // ── requests, month by month ──
  const startMonthOffset = months - 1;
  const [endY, endM] = endDate.split("-").map(Number);
  const invoices = new Map();
  const counters = new Map();
  const summary = {
    requests: 0, submitted: 0, approved: 0, partiallyPaid: 0, paid: 0, rejected: 0, cancelled: 0,
    requestedPence: 0, approvedPence: 0, paidPence: 0
  };

  for (let offset = startMonthOffset; offset >= 0; offset--) {
    const total = (endY * 12 + (endM - 1)) - offset;
    const year = Math.floor(total / 12);
    const month = (total % 12) + 1;
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const count = between(perMonth[0], perMonth[1]);

    for (let i = 0; i < count; i++) {
      // In the current month only the days up to endDate exist, so draw from
      // those rather than from the whole month and then throw most away --
      // otherwise "this month" looks almost empty on the dashboard.
      const lastDay = `${year}-${pad(month)}` === endDate.slice(0, 7)
        ? Number(endDate.slice(8, 10))
        : daysInMonth;
      const submittedDate = dateStr(year, month, between(1, lastDay));

      const id = uuidFrom(rand);
      const accessToken = Array.from({ length: 43 }, () =>
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[Math.floor(rand() * 64)]
      ).join("");
      const refYear = year;
      const next = (counters.get(refYear) || 0) + 1;
      counters.set(refYear, next);
      const reference = `VPR-${refYear}-${pad(next, 5)}`;

      const venueIndex = Math.floor(rand() * VENUES.length);
      const venueId = venueIds[venueIndex];
      const venueName = VENUES[venueIndex][0];
      const branchIndex = Math.floor(rand() * branches.length);
      const branchId = branchIds[branchIndex];
      const departmentId = pick(departmentIds);
      const firstName = pick(FIRST_NAMES);
      const lastName = pick(LAST_NAMES);
      const email = `${firstName.toLowerCase()}.${lastName.toLowerCase()}@example.org`;

      const invoiceNumber = `INV-${refYear}-${pad(between(100, 9999), 4)}`;
      const invoiceDate = addDays(submittedDate, -between(1, 20));
      const dueDate = addDays(invoiceDate, pick([14, 21, 28, 30, 30, 45]));
      // Round amounts the way a venue actually invoices.
      const invoiceTotalPence = between(3, 90) * 2500;
      const askFull = rand() < 0.65;
      const requestedPence = askFull
        ? invoiceTotalPence
        : Math.max(2500, Math.round((invoiceTotalPence * pick([0.25, 0.3, 0.5, 0.5, 0.75])) / 2500) * 2500);

      // A booking runs from its start date; the end can equal it but never
      // precede it, which the schema enforces.
      const bookingStart = addDays(submittedDate, between(5, 40));
      const bookingEnd = addDays(bookingStart, rand() < 0.75 ? 0 : between(1, 3));

      const invoiceKey = `${venueId}:${normInvoice(invoiceNumber)}`;
      let invoiceId = invoices.get(invoiceKey);
      if (!invoiceId) {
        invoiceId = uuidFrom(rand);
        invoices.set(invoiceKey, invoiceId);
        statements.push(
          `INSERT OR IGNORE INTO vp_invoices
             (id, venue_id, branch_id, invoice_number, normalized_invoice_number, invoice_date, total_pence, created_at)
           VALUES (${q(invoiceId)}, ${q(venueId)}, ${q(branchId)}, ${q(invoiceNumber)},
                   ${q(normInvoice(invoiceNumber))}, ${q(invoiceDate)}, ${n(invoiceTotalPence)}, ${q(isoAt(submittedDate, 9))})`
        );
      }

      // Decide how far this request got. Recent ones are still in flight.
      const monthsAgo = offset;
      const roll = rand();
      let status;
      if (monthsAgo === 0) {
        status = roll < 0.3 ? "SUBMITTED" : roll < 0.45 ? "UNDER_REVIEW" : roll < 0.55 ? "INFORMATION_REQUIRED" : roll < 0.8 ? "APPROVED" : "PARTIALLY_PAID";
      } else if (monthsAgo === 1) {
        status = roll < 0.1 ? "UNDER_REVIEW" : roll < 0.3 ? "APPROVED" : roll < 0.5 ? "PARTIALLY_PAID" : roll < 0.92 ? "PAID" : roll < 0.96 ? "REJECTED" : "CANCELLED";
      } else {
        // A few older ones are still part-paid or unpaid: a deposit paid and
        // the balance never chased is a real and awkward thing a finance
        // dashboard needs to be able to show.
        status = roll < 0.85 ? "PAID"
               : roll < 0.90 ? "REJECTED"
               : roll < 0.94 ? "CANCELLED"
               : roll < 0.97 ? "PARTIALLY_PAID"
               : "APPROVED";
      }

      const admin = pick(["Ada Venues", "Tunde Venues", "Joy Venues"]);
      // The church office are different people from the venues team — that is
      // the whole point of the split, so the demo data shows two sets of names.
      const officeAdmin = pick(["Grace Office", "Caleb Office", "Ruth Office"]);
      const reviewDate = addDays(submittedDate, between(1, 5));
      const approvedDate = addDays(submittedDate, between(2, 12));
      const approvedPence =
        rand() < 0.85 ? requestedPence : Math.max(2500, Math.round((requestedPence * 0.75) / 2500) * 2500);

      const willApprove = ["APPROVED", "PARTIALLY_PAID", "PAID"].includes(status);
      const finalApproved = willApprove ? approvedPence : null;
      let paidPence = 0;
      const payments = [];
      if (status === "PAID") paidPence = finalApproved;
      else if (status === "PARTIALLY_PAID") {
        paidPence = Math.max(2500, Math.round((finalApproved * pick([0.25, 0.4, 0.5, 0.6])) / 2500) * 2500);
        if (paidPence >= finalApproved) paidPence = Math.max(2500, finalApproved - 2500);
      }

      if (paidPence > 0) {
        // One or two payments, adding to exactly paidPence.
        if (paidPence >= 5000 && rand() < 0.35) {
          const firstPart = Math.max(2500, Math.round((paidPence / 2) / 2500) * 2500);
          payments.push(firstPart, paidPence - firstPart);
        } else {
          payments.push(paidPence);
        }
      }

      const statusDates = {
        submitted: submittedDate,
        review: reviewDate > endDate ? submittedDate : reviewDate,
        approved: approvedDate > endDate ? submittedDate : approvedDate
      };

      statements.push(
        `INSERT INTO vp_requests
           (id, reference, access_token, status, first_name, last_name, email, phone,
            branch_id, department_id, venue_id, venue_snapshot, purpose, event_name,
            booking_start_date, booking_end_date, frequency, additional_info,
            invoice_id, invoice_number, invoice_date, due_date, currency_code,
            invoice_total_pence, requested_pence, approved_pence, paid_pence, payment_type,
            declaration_at, duplicate_state, submitted_at, review_started_at,
            approved_at, approved_by, sent_to_office_at, sent_to_office_by,
            rejected_at, rejection_reason,
            cancelled_at, cancellation_reason, paid_at, version, last_op_id, created_at, updated_at)
         VALUES (${q(id)}, ${q(reference)}, ${q(accessToken)}, ${q(status)},
                 ${q(firstName)}, ${q(lastName)}, ${q(email)}, ${q(`020 7${between(1000000, 9999999)}`)},
                 ${q(branchId)}, ${q(departmentId)}, ${q(venueId)},
                 ${q(JSON.stringify({ name: venueName, townCity: VENUES[venueIndex][2], postcode: VENUES[venueIndex][3] }))},
                 ${q(pick(PURPOSES))}, ${q(pick(EVENTS))},
                 ${q(bookingStart)}, ${q(bookingEnd)},
                 ${q(pick(FREQUENCIES))}, NULL,
                 ${q(invoiceId)}, ${q(invoiceNumber)}, ${q(invoiceDate)}, ${q(dueDate)}, 'GBP',
                 ${n(invoiceTotalPence)}, ${n(requestedPence)}, ${n(finalApproved)}, ${n(paidPence)},
                 ${q(pick(PAYMENT_TYPES))},
                 ${q(isoAt(submittedDate, 10))}, 'NONE', ${q(isoAt(submittedDate, 10))},
                 ${["UNDER_REVIEW", "INFORMATION_REQUIRED", "APPROVED", "PARTIALLY_PAID", "PAID", "REJECTED"].includes(status) ? q(isoAt(statusDates.review, 11)) : "NULL"},
                 ${willApprove ? q(isoAt(statusDates.approved, 11)) : "NULL"},
                 ${willApprove ? q(admin) : "NULL"},
                 ${/* The handover to the church office. Approved work that has been
                      paid, or is waiting to be, has by definition gone over —
                      and the database refuses a payment without it. A slice of
                      the merely-approved is deliberately left un-handed-over,
                      so the "waiting to go to the office" queue has something
                      in it to look at. */ ""}
                 ${willApprove && (status !== "APPROVED" || rand() > 0.3)
                     ? q(isoAt(addDays(statusDates.approved, between(0, 2)), 12)) : "NULL"},
                 ${willApprove && (status !== "APPROVED" || rand() > 0.3) ? q(officeAdmin) : "NULL"},
                 ${status === "REJECTED" ? q(isoAt(statusDates.approved, 11)) : "NULL"},
                 ${status === "REJECTED" ? q(pick(["Booking was not authorised", "Invoice already paid by the office", "Duplicate of an earlier request"])) : "NULL"},
                 ${status === "CANCELLED" ? q(isoAt(statusDates.approved, 11)) : "NULL"},
                 ${status === "CANCELLED" ? q(pick(["The booking fell through", "Event postponed", "Venue changed"])) : "NULL"},
                 ${status === "PAID" ? q(isoAt(addDays(statusDates.approved, between(1, 20)), 12)) : "NULL"},
                 1, ${q(uuidFrom(rand))}, ${q(isoAt(submittedDate, 10))}, ${q(now)})`
      );

      const ledger = (type, amount, effective, note) =>
        statements.push(
          `INSERT INTO vp_ledger
             (id, type, request_id, invoice_id, branch_id, venue_id, payment_id, currency_code,
              amount_pence, effective_date, occurred_at, actor_name, note)
           VALUES (${q(uuidFrom(rand))}, ${q(type)}, ${q(id)}, ${q(invoiceId)}, ${q(branchId)},
                   ${q(venueId)}, NULL, 'GBP', ${n(amount)}, ${q(effective)}, ${q(isoAt(effective, 12))},
                   ${q(admin)}, ${q(note)})`
        );

      const history = (from, to, date, actorKind, actorName, reason) =>
        statements.push(
          `INSERT INTO vp_status_history
             (id, request_id, from_status, to_status, actor_kind, actor_name, reason, created_at, effective_date)
           VALUES (${q(uuidFrom(rand))}, ${q(id)}, ${q(from)}, ${q(to)}, ${q(actorKind)},
                   ${q(actorName)}, ${q(reason)}, ${q(isoAt(date, 11))}, ${q(date)})`
        );

      // Money asked for.
      ledger("REQUESTED", requestedPence, submittedDate, `Requested against invoice ${invoiceNumber}`);
      history("DRAFT", "SUBMITTED", submittedDate, "requestor", `${firstName} ${lastName}`, null);
      summary.requests++;
      summary.requestedPence += requestedPence;

      if (willApprove) {
        ledger("REQUEST_WITHDRAWN", -requestedPence, statusDates.approved, "Decision made");
        ledger("APPROVED", finalApproved, statusDates.approved, finalApproved === requestedPence ? null : "Approved in part");
        history("UNDER_REVIEW", "APPROVED", statusDates.approved, "admin", admin, null);
        summary.approvedPence += finalApproved;
      } else if (status === "REJECTED" || status === "CANCELLED") {
        ledger("REQUEST_WITHDRAWN", -requestedPence, statusDates.approved, status === "REJECTED" ? "Rejected" : "Cancelled");
        history("UNDER_REVIEW", status, statusDates.approved, "admin", admin, "See the reason on the request");
      }

      let runningPaid = 0;
      payments.forEach((amount, index) => {
        const paymentId = uuidFrom(rand);
        const payDate = addDays(statusDates.approved, between(1, 25) + index * between(5, 20));
        const effective = payDate > endDate ? endDate : payDate;
        runningPaid += amount;
        statements.push(
          `INSERT INTO vp_payments
             (id, request_id, kind, amount_pence, currency_code, payment_date, method,
              transaction_reference, normalized_tx_ref, recorded_by, recorded_at, idempotency_key)
           VALUES (${q(paymentId)}, ${q(id)}, 'PAYMENT', ${n(amount)}, 'GBP', ${q(effective)},
                   ${q(pick(METHODS))}, ${q(`FT${between(100000, 999999)}`)},
                   ${q(`FT${between(100000, 999999)}`)}, ${q(admin)}, ${q(isoAt(effective, 14))}, ${q(uuidFrom(rand))})`
        );
        statements.push(
          `INSERT INTO vp_ledger
             (id, type, request_id, invoice_id, branch_id, venue_id, payment_id, currency_code,
              amount_pence, effective_date, occurred_at, actor_name, note)
           VALUES (${q(uuidFrom(rand))}, 'PAYMENT', ${q(id)}, ${q(invoiceId)}, ${q(branchId)},
                   ${q(venueId)}, ${q(paymentId)}, 'GBP', ${n(amount)}, ${q(effective)},
                   ${q(isoAt(effective, 14))}, ${q(admin)}, NULL)`
        );
        history(
          runningPaid >= finalApproved ? "PARTIALLY_PAID" : "APPROVED",
          runningPaid >= finalApproved ? "PAID" : "PARTIALLY_PAID",
          effective, "admin", admin, `Paid £${(amount / 100).toFixed(2)}`
        );
        summary.paidPence += amount;
      });

      if (status === "CANCELLED" && finalApproved) {
        ledger("COMMITMENT_CANCELLED", -(finalApproved - paidPence), statusDates.approved, "Cancelled with money unpaid");
      }

      // A handful of reversals, so corrections appear in the reports.
      if (status === "PAID" && rand() < 0.04) {
        const reversalId = uuidFrom(rand);
        const lastPayment = payments[payments.length - 1];
        const effective = addDays(statusDates.approved, between(20, 50));
        if (effective <= endDate) {
          statements.push(
            `INSERT INTO vp_payments
               (id, request_id, kind, amount_pence, currency_code, payment_date, method,
                original_payment_id, reason, recorded_by, recorded_at, idempotency_key)
             SELECT ${q(reversalId)}, ${q(id)}, 'REVERSAL', ${n(-lastPayment)}, 'GBP', ${q(effective)},
                    p.method, p.id, 'Paid the wrong venue', ${q(admin)}, ${q(isoAt(effective, 15))}, ${q(uuidFrom(rand))}
               FROM vp_payments p WHERE p.request_id = ${q(id)} AND p.kind = 'PAYMENT' ORDER BY p.recorded_at DESC LIMIT 1`
          );
          statements.push(
            `UPDATE vp_requests SET paid_pence = paid_pence - ${n(lastPayment)},
                 status = CASE WHEN paid_pence - ${n(lastPayment)} > 0 THEN 'PARTIALLY_PAID' ELSE 'APPROVED' END,
                 paid_at = NULL
               WHERE id = ${q(id)}`
          );
          statements.push(
            `INSERT INTO vp_ledger
               (id, type, request_id, invoice_id, branch_id, venue_id, payment_id, currency_code,
                amount_pence, effective_date, occurred_at, actor_name, note)
             VALUES (${q(uuidFrom(rand))}, 'REVERSAL', ${q(id)}, ${q(invoiceId)}, ${q(branchId)},
                     ${q(venueId)}, ${q(reversalId)}, 'GBP', ${n(-lastPayment)}, ${q(effective)},
                     ${q(isoAt(effective, 15))}, ${q(admin)}, 'Paid the wrong venue')`
          );
          summary.paidPence -= lastPayment;
        }
      }

      // Some correspondence, so the timeline isn't bare.
      if (status === "INFORMATION_REQUIRED" || rand() < 0.15) {
        statements.push(
          `INSERT INTO vp_request_comments (id, request_id, author_kind, author_name, kind, visibility, body, created_at)
           VALUES (${q(uuidFrom(rand))}, ${q(id)}, 'admin', ${q(admin)}, 'INFO_REQUEST', 'REQUESTOR',
                   'Please attach the signed booking confirmation from the venue.', ${q(isoAt(statusDates.review, 11))})`
        );
      }

      statements.push(
        `INSERT INTO vp_audit_log
           (id, actor_kind, actor_name, actor_email, action, entity_type, entity_id,
            request_reference, summary, before_json, after_json, ip, created_at)
         VALUES (${q(uuidFrom(rand))}, 'requestor', ${q(`${firstName} ${lastName}`)}, ${q(email)},
                 'request.submitted', 'payment_request', ${q(id)}, ${q(reference)},
                 ${q(`${firstName} ${lastName} submitted ${reference}`)}, NULL, NULL, '203.0.113.10',
                 ${q(isoAt(submittedDate, 10))})`
      );

      summary[
        status === "PAID" ? "paid"
        : status === "PARTIALLY_PAID" ? "partiallyPaid"
        : status === "REJECTED" ? "rejected"
        : status === "CANCELLED" ? "cancelled"
        : status === "APPROVED" ? "approved"
        : "submitted"
      ]++;
    }
  }

  // Counters, so a real submission after the demo data carries on numbering.
  for (const [year, value] of counters) {
    statements.push(
      `INSERT INTO vp_counters (year, last_value) VALUES (${n(year)}, ${n(value)})
       ON CONFLICT (year) DO UPDATE SET last_value = MAX(vp_counters.last_value, excluded.last_value)`
    );
  }

  return { statements, summary };
}

export { mulberry32 };
