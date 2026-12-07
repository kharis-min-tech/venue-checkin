/**
 * Venue Payments — database definition (Cloudflare D1 / SQLite).
 *
 * This file is the SINGLE SOURCE for the `vp_` tables. `npm run vp:ddl`
 * regenerates the "Venue Payments" block in schema.sql from it, and the
 * tests create their database straight from VP_DDL, so a brand-new database
 * and the tests can never drift apart.
 *
 * Migrations are NOT generated. A change here needs a new numbered migration
 * written by hand: the earlier ones have already run against the live
 * database, so rewriting one makes it a record of something that never
 * happened — and a fresh database would then be handed the same column
 * twice, once by 003 and once by the ALTER TABLE that followed it.
 *
 * Conventions (matching the rest of this repo)
 *   money      INTEGER pence, like requisitions.total_cost_pence
 *   dates      TEXT 'YYYY-MM-DD' (business dates — no timezone drift)
 *   timestamps TEXT ISO 8601 UTC
 *   booleans   INTEGER 0/1
 *   enums      TEXT + a CHECK constraint
 *   JSON       TEXT
 *   ids        TEXT (crypto.randomUUID), never a name
 *
 * The reference implementation (../kharis-venue-payments) enforces its money
 * rules in Postgres with row locks, partial unique indexes, check constraints
 * and append-only triggers. D1 has no row locks and no BEGIN/COMMIT, so the
 * rules live in three places here instead:
 *   1. the CHECK constraints below (single-row invariants),
 *   2. the triggers below (append-only tables, permanent references, legal
 *      status changes),
 *   3. conditional statements inside one env.DB.batch() in src/vp/*.js
 *      (cross-row invariants, e.g. "combined requests never exceed the
 *      invoice"), which is where concurrency is settled.
 */

// Every statement is separate so it can be fed to DB.batch() one at a time
// (D1's exec() can't handle multi-line statements such as CREATE TRIGGER).
export const VP_DDL = [

// ───────────────────────────── Organisation ─────────────────────────────

`CREATE TABLE IF NOT EXISTS vp_branches (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL UNIQUE,
  code       TEXT,
  is_active  INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT    NOT NULL
)`,

`CREATE TABLE IF NOT EXISTS vp_departments (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL UNIQUE,
  is_active  INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT    NOT NULL
)`,

// Admin-editable settings. Secrets never live here — they are Worker secrets.
`CREATE TABLE IF NOT EXISTS vp_settings (
  key        TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL,                 -- JSON
  updated_at TEXT NOT NULL,
  updated_by TEXT                           -- admin name
)`,

// ───────────────────────────── Venue register ─────────────────────────────

`CREATE TABLE IF NOT EXISTS vp_venues (
  id                  TEXT    PRIMARY KEY,
  name                TEXT    NOT NULL,
  normalized_name     TEXT    NOT NULL,     -- src/vp/normalize.js
  address_line1       TEXT    NOT NULL,
  address_line2       TEXT,
  town_city           TEXT    NOT NULL,
  county_region       TEXT,
  postcode            TEXT,
  normalized_postcode TEXT    NOT NULL DEFAULT '',   -- '' where the country has none
  country_code        TEXT    NOT NULL DEFAULT 'GB',
  contact_name        TEXT,
  contact_email       TEXT,
  contact_phone       TEXT,
  website             TEXT,
  notes               TEXT,
  status              TEXT    NOT NULL DEFAULT 'ACTIVE'
                              CHECK (status IN ('ACTIVE', 'ARCHIVED', 'MERGED')),
  merged_into_id      TEXT    REFERENCES vp_venues(id),
  created_by          TEXT,
  created_at          TEXT    NOT NULL,
  updated_at          TEXT    NOT NULL,
  CHECK (status <> 'MERGED' OR merged_into_id IS NOT NULL),
  CHECK (merged_into_id IS NULL OR merged_into_id <> id)
)`,

`CREATE INDEX IF NOT EXISTS idx_vp_venues_status_name ON vp_venues (status, normalized_name)`,
`CREATE INDEX IF NOT EXISTS idx_vp_venues_postcode    ON vp_venues (normalized_postcode)`,
// Identical venues can never be created twice, even by simultaneous requests.
// Merged records are excluded so a merged duplicate never blocks anything.
`CREATE UNIQUE INDEX IF NOT EXISTS idx_vp_venues_identity
  ON vp_venues (normalized_name, normalized_postcode, country_code)
  WHERE status <> 'MERGED'`,

`CREATE TABLE IF NOT EXISTS vp_venue_aliases (
  id               TEXT NOT NULL PRIMARY KEY,
  venue_id         TEXT NOT NULL REFERENCES vp_venues(id) ON DELETE CASCADE,
  alias            TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  created_at       TEXT NOT NULL
)`,

`CREATE UNIQUE INDEX IF NOT EXISTS idx_vp_aliases_venue ON vp_venue_aliases (venue_id, normalized_alias)`,
`CREATE INDEX IF NOT EXISTS idx_vp_aliases_norm         ON vp_venue_aliases (normalized_alias)`,

// ───────────────────────────── Invoices ─────────────────────────────

// One row per supplier invoice. Several requests (deposit, instalments…) may
// point at the same invoice; their combined active amounts can never exceed
// total_pence — enforced by the conditional statements in src/vp/invoices.js.
`CREATE TABLE IF NOT EXISTS vp_invoices (
  id                        TEXT    PRIMARY KEY,
  venue_id                  TEXT    NOT NULL REFERENCES vp_venues(id),
  branch_id                 TEXT    NOT NULL REFERENCES vp_branches(id),
  invoice_number            TEXT    NOT NULL,
  normalized_invoice_number TEXT    NOT NULL,
  invoice_date              TEXT    NOT NULL,
  currency_code             TEXT    NOT NULL DEFAULT 'GBP',
  total_pence               INTEGER NOT NULL CHECK (total_pence > 0),
  created_at                TEXT    NOT NULL
)`,

`CREATE UNIQUE INDEX IF NOT EXISTS idx_vp_invoices_identity ON vp_invoices (venue_id, normalized_invoice_number)`,
`CREATE INDEX IF NOT EXISTS idx_vp_invoices_number          ON vp_invoices (normalized_invoice_number)`,

// ───────────────────────────── Payment requests ─────────────────────────────

`CREATE TABLE IF NOT EXISTS vp_requests (
  id                     TEXT    PRIMARY KEY,
  -- VPR-YYYY-NNNNN. Assigned once on first submission, never changed.
  reference              TEXT    UNIQUE,
  -- 256-bit secret behind the requestor's private link, /venue-payments/track/<token>.
  -- Requestors have no accounts: this link is how they follow their request.
  access_token           TEXT    UNIQUE,
  status                 TEXT    NOT NULL DEFAULT 'DRAFT' CHECK (status IN (
                                   'DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'INFORMATION_REQUIRED',
                                   'APPROVED', 'PARTIALLY_PAID', 'PAID', 'REJECTED', 'CANCELLED')),

  first_name             TEXT    NOT NULL DEFAULT '',
  last_name              TEXT    NOT NULL DEFAULT '',
  email                  TEXT    NOT NULL DEFAULT '',
  phone                  TEXT,

  branch_id              TEXT    REFERENCES vp_branches(id),
  department_id          TEXT    REFERENCES vp_departments(id),
  venue_id               TEXT    REFERENCES vp_venues(id),
  -- Venue details as they stood at submission, so later venue edits never
  -- rewrite history. JSON.
  venue_snapshot         TEXT,

  purpose                TEXT    CHECK (purpose IS NULL OR purpose IN (
                                   'SUNDAY_SERVICE', 'MIDWEEK_SERVICE', 'CONFERENCE', 'SPECIAL_CHURCH_EVENT',
                                   'DEPARTMENTAL_EVENT', 'OUTREACH_PROGRAMME', 'TRAINING_OR_MEETING',
                                   'REHEARSAL', 'OTHER')),
  purpose_other          TEXT,
  event_name             TEXT,
  booking_start_date     TEXT,
  booking_end_date       TEXT,
  frequency              TEXT    CHECK (frequency IS NULL OR frequency IN (
                                   'ONE_OFF', 'WEEKLY', 'FORTNIGHTLY', 'MONTHLY', 'RECURRING', 'OTHER')),
  frequency_other        TEXT,
  additional_info        TEXT,

  invoice_id             TEXT    REFERENCES vp_invoices(id),
  invoice_number         TEXT,
  invoice_date           TEXT,
  due_date               TEXT,
  currency_code          TEXT    NOT NULL DEFAULT 'GBP',
  invoice_total_pence    INTEGER CHECK (invoice_total_pence IS NULL OR invoice_total_pence > 0),
  requested_pence        INTEGER CHECK (requested_pence IS NULL OR requested_pence > 0),
  approved_pence         INTEGER CHECK (approved_pence IS NULL OR approved_pence > 0),
  paid_pence             INTEGER NOT NULL DEFAULT 0 CHECK (paid_pence >= 0),
  payment_type           TEXT    CHECK (payment_type IS NULL OR payment_type IN (
                                   'FULL_PAYMENT', 'DEPOSIT', 'INSTALMENT', 'OUTSTANDING_BALANCE')),
  payment_instructions   TEXT,
  additional_comments    TEXT,
  declaration_at         TEXT,

  duplicate_state        TEXT    NOT NULL DEFAULT 'NONE'
                                 CHECK (duplicate_state IN ('NONE', 'FLAGGED', 'CLEARED')),
  duplicate_reasons      TEXT,                     -- JSON array of findings
  duplicate_cleared_by   TEXT,
  duplicate_cleared_at   TEXT,
  duplicate_clear_reason TEXT,

  submitted_at           TEXT,
  review_started_at      TEXT,
  approved_at            TEXT,
  approved_by            TEXT,                     -- admin name

  -- The handover from the venues team to the church office.
  --
  -- This is a stage on top of APPROVED rather than a status of its own:
  -- SQLite cannot alter the CHECK constraint above without rebuilding the
  -- whole table, and a stage needs no rebuild. "With the office" means
  -- status = 'APPROVED' AND sent_to_office_at IS NOT NULL, and the
  -- vp_payments_require_handover trigger below makes that a rule the database
  -- enforces, not just a convention the service layer follows.
  --
  -- Sending back clears sent_to_office_at and keeps returned_*, so the row
  -- says both where it is now and that it has been round once before.
  sent_to_office_at      TEXT,
  sent_to_office_by      TEXT,                     -- admin name, venues team
  returned_at            TEXT,
  returned_by            TEXT,                     -- admin name, church office
  returned_reason        TEXT,

  rejected_at            TEXT,
  rejection_reason       TEXT,
  cancelled_at           TEXT,
  cancellation_reason    TEXT,
  paid_at                TEXT,

  cloned_from_id         TEXT,
  -- Optimistic-locking counter, bumped on every write. With no row locks it
  -- is how a stale edit is refused: every change says which version it read.
  version                INTEGER NOT NULL DEFAULT 1,
  -- A fresh id stamped by whichever statement last changed this row.
  --
  -- The version alone can't identify WHOSE change applied: two people acting at
  -- the same moment both read version N and both compute N+1, so after the
  -- winner commits, the loser's "did my change apply?" test would wrongly say
  -- yes — and because a D1 batch can't be aborted from JavaScript, the loser's
  -- ledger line, audit entry and email would all be written for a change that
  -- never happened. This column is unique per attempt, so every dependent
  -- statement in a batch can ask the one question that matters: was it mine?
  last_op_id             TEXT,

  created_at             TEXT    NOT NULL,
  updated_at             TEXT    NOT NULL,

  -- paid <= approved <= requested <= invoice total.
  -- The two cross-field rungs are exempt while the row is a DRAFT: a draft is
  -- saved as the person types, and a half-filled form must not be refused by
  -- the database. They bind from SUBMITTED onwards, which is the point at
  -- which the figures mean anything — and submission itself is guarded against
  -- the invoice total across ALL requests (see src/vp/invoices.js), which is
  -- the rule a single-row CHECK can't express anyway.
  CHECK (status = 'DRAFT' OR requested_pence IS NULL OR invoice_total_pence IS NULL OR requested_pence <= invoice_total_pence),
  CHECK (status = 'DRAFT' OR approved_pence  IS NULL OR requested_pence     IS NULL OR approved_pence  <= requested_pence),
  -- Never exempt: a payment can only ever exist against an approved amount.
  CHECK (paid_pence = 0 OR (approved_pence IS NOT NULL AND paid_pence <= approved_pence)),
  CHECK (booking_start_date IS NULL OR booking_end_date IS NULL OR booking_end_date >= booking_start_date),
  -- VPR-YYYY-NNNNN with five or more digits.
  --
  -- Checked piece by piece rather than with one pattern, because D1's SQLite
  -- refuses any LIKE or GLOB pattern longer than 50 characters ("LIKE or GLOB
  -- pattern too complex") and the single pattern for this format is 51. Each
  -- piece below is well inside that limit, and together they are exactly
  -- ^VPR-\d{4}-\d{5,}$ — length >= 14 is what requires the five digits.
  CHECK (reference IS NULL OR (
               length(reference) >= 14
           AND substr(reference, 1, 4)  = 'VPR-'
           AND substr(reference, 5, 4)  GLOB '[0-9][0-9][0-9][0-9]'
           AND substr(reference, 9, 1)  = '-'
           AND substr(reference, 10)    NOT GLOB '*[^0-9]*')),
  -- Anything past Draft must have a reference.
  CHECK (status = 'DRAFT' OR reference IS NOT NULL)
)`,

`CREATE INDEX IF NOT EXISTS idx_vp_requests_status_due ON vp_requests (status, due_date)`,
// The church office queue: approved, handed over, not yet fully paid.
// Partial, so it indexes the handful of requests actually waiting for money
// rather than the whole table.
`CREATE INDEX IF NOT EXISTS vp_requests_with_office ON vp_requests (sent_to_office_at)
 WHERE sent_to_office_at IS NOT NULL AND status IN ('APPROVED', 'PARTIALLY_PAID')`,
`CREATE INDEX IF NOT EXISTS idx_vp_requests_branch     ON vp_requests (branch_id, status)`,
`CREATE INDEX IF NOT EXISTS idx_vp_requests_venue      ON vp_requests (venue_id)`,
`CREATE INDEX IF NOT EXISTS idx_vp_requests_invoice    ON vp_requests (invoice_id)`,
`CREATE INDEX IF NOT EXISTS idx_vp_requests_email      ON vp_requests (email)`,
`CREATE INDEX IF NOT EXISTS idx_vp_requests_submitted  ON vp_requests (submitted_at)`,

`CREATE TABLE IF NOT EXISTS vp_booking_dates (
  id         TEXT NOT NULL PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES vp_requests(id) ON DELETE CASCADE,
  date       TEXT NOT NULL
)`,

`CREATE UNIQUE INDEX IF NOT EXISTS idx_vp_booking_dates ON vp_booking_dates (request_id, date)`,

`CREATE TABLE IF NOT EXISTS vp_request_comments (
  id          TEXT NOT NULL PRIMARY KEY,
  request_id  TEXT NOT NULL REFERENCES vp_requests(id) ON DELETE CASCADE,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('admin', 'requestor', 'system')),
  author_name TEXT,
  kind        TEXT NOT NULL DEFAULT 'NOTE'
                   CHECK (kind IN ('NOTE', 'INFO_REQUEST', 'INFO_RESPONSE', 'SYSTEM')),
  visibility  TEXT NOT NULL DEFAULT 'REQUESTOR' CHECK (visibility IN ('INTERNAL', 'REQUESTOR')),
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL
)`,

`CREATE INDEX IF NOT EXISTS idx_vp_comments_request ON vp_request_comments (request_id, created_at)`,

`CREATE TABLE IF NOT EXISTS vp_status_history (
  id          TEXT NOT NULL PRIMARY KEY,
  request_id  TEXT NOT NULL REFERENCES vp_requests(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor_kind  TEXT NOT NULL DEFAULT 'admin',
  actor_name  TEXT,
  reason      TEXT,
  created_at  TEXT NOT NULL,
  -- The reporting engine reads statuses as at a date, so it needs the day too.
  effective_date TEXT NOT NULL
)`,

`CREATE INDEX IF NOT EXISTS idx_vp_history_request ON vp_status_history (request_id, created_at)`,

// ───────────────────────────── Payments ─────────────────────────────

// Append-only. A mistake is fixed by a REVERSAL or ADJUSTMENT row pointing at
// the original; nothing is ever overwritten or deleted (see the triggers).
`CREATE TABLE IF NOT EXISTS vp_payments (
  id                    TEXT    PRIMARY KEY,
  request_id            TEXT    NOT NULL REFERENCES vp_requests(id),
  kind                  TEXT    NOT NULL DEFAULT 'PAYMENT'
                                CHECK (kind IN ('PAYMENT', 'REVERSAL', 'ADJUSTMENT')),
  -- Positive for payments; signed for corrections (negative reduces the amount paid).
  amount_pence          INTEGER NOT NULL,
  currency_code         TEXT    NOT NULL DEFAULT 'GBP',
  -- Actual payment date (PAYMENT) or effective date (corrections).
  payment_date          TEXT    NOT NULL,
  method                TEXT    CHECK (method IS NULL OR method IN (
                                  'BANK_TRANSFER', 'DEBIT_CARD', 'CREDIT_CARD',
                                  'DIRECT_DEBIT', 'CHEQUE', 'OTHER')),
  transaction_reference TEXT,
  normalized_tx_ref     TEXT,
  original_payment_id   TEXT    REFERENCES vp_payments(id),
  reason                TEXT,
  comments              TEXT,
  recorded_by           TEXT    NOT NULL,          -- admin name
  recorded_at           TEXT    NOT NULL,
  idempotency_key       TEXT    NOT NULL UNIQUE,
  CHECK ((kind =  'PAYMENT' AND amount_pence > 0)
      OR (kind <> 'PAYMENT' AND amount_pence <> 0)),
  CHECK (kind = 'PAYMENT' OR (original_payment_id IS NOT NULL AND reason IS NOT NULL))
)`,

`CREATE INDEX IF NOT EXISTS idx_vp_payments_request ON vp_payments (request_id, recorded_at)`,
`CREATE INDEX IF NOT EXISTS idx_vp_payments_txref   ON vp_payments (normalized_tx_ref)`,
// The same bank transaction can't be recorded twice against one request.
`CREATE UNIQUE INDEX IF NOT EXISTS idx_vp_payments_request_txref
  ON vp_payments (request_id, normalized_tx_ref) WHERE kind = 'PAYMENT'`,

// ───────────────────────────── Financial ledger ─────────────────────────────

// Append-only. Every change to money (requested, approved, paid, corrected,
// cancelled) is written here with its effective date, so month-end balances
// can be rebuilt exactly as they stood. Every figure on the dashboard comes
// from this table — nothing is estimated.
`CREATE TABLE IF NOT EXISTS vp_ledger (
  id             TEXT    PRIMARY KEY,
  type           TEXT    NOT NULL CHECK (type IN (
                           'REQUESTED', 'REQUEST_WITHDRAWN', 'APPROVED', 'PAYMENT',
                           'REVERSAL', 'ADJUSTMENT', 'COMMITMENT_CANCELLED')),
  request_id     TEXT    NOT NULL REFERENCES vp_requests(id),
  invoice_id     TEXT,
  branch_id      TEXT,
  venue_id       TEXT,
  payment_id     TEXT,
  currency_code  TEXT    NOT NULL DEFAULT 'GBP',
  amount_pence   INTEGER NOT NULL,
  effective_date TEXT    NOT NULL,
  occurred_at    TEXT    NOT NULL,
  actor_name     TEXT,
  note           TEXT
)`,

`CREATE INDEX IF NOT EXISTS idx_vp_ledger_date    ON vp_ledger (effective_date, type)`,
`CREATE INDEX IF NOT EXISTS idx_vp_ledger_request ON vp_ledger (request_id)`,
`CREATE INDEX IF NOT EXISTS idx_vp_ledger_branch  ON vp_ledger (branch_id, effective_date)`,
`CREATE INDEX IF NOT EXISTS idx_vp_ledger_venue   ON vp_ledger (venue_id, effective_date)`,

// ───────────────────────────── Documents ─────────────────────────────

// The file itself lives in R2 (VP_FILES). Nothing is ever served straight
// from the bucket: downloads go through the Worker on a short-lived
// HMAC-signed link tied to the admin session or that request's tracking token.
`CREATE TABLE IF NOT EXISTS vp_documents (
  id               TEXT    PRIMARY KEY,
  request_id       TEXT    REFERENCES vp_requests(id),
  payment_id       TEXT    REFERENCES vp_payments(id),
  kind             TEXT    NOT NULL CHECK (kind IN (
                             'INVOICE', 'BOOKING_CONFIRMATION', 'SUPPORTING',
                             'PROOF_OF_PAYMENT', 'CREDIT_NOTE', 'CORRESPONDENCE')),
  r2_key           TEXT    NOT NULL UNIQUE,
  original_name    TEXT    NOT NULL,
  mime_type        TEXT    NOT NULL,
  size_bytes       INTEGER NOT NULL,
  sha256           TEXT    NOT NULL,
  scan_status      TEXT    NOT NULL DEFAULT 'PENDING'
                           CHECK (scan_status IN ('PENDING', 'CLEAN', 'QUARANTINED')),
  scan_detail      TEXT,
  -- A replaced invoice keeps its row: is_current = 0 and superseded_by_id
  -- points at the replacement.
  version          INTEGER NOT NULL DEFAULT 1,
  is_current       INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
  superseded_by_id TEXT    REFERENCES vp_documents(id),
  -- Who may attach this file while it is still unattached. The reference used
  -- the uploader's user id; with no accounts it is the random key the open
  -- form holds ('form:<random>' / 'admin:<random>').
  owner_key        TEXT    NOT NULL,
  uploaded_by      TEXT    NOT NULL,          -- display name
  created_at       TEXT    NOT NULL
)`,

`CREATE INDEX IF NOT EXISTS idx_vp_documents_request ON vp_documents (request_id, kind)`,
`CREATE INDEX IF NOT EXISTS idx_vp_documents_sha     ON vp_documents (sha256)`,
`CREATE INDEX IF NOT EXISTS idx_vp_documents_owner   ON vp_documents (owner_key, request_id)`,

// ───────────────────────────── Email outbox ─────────────────────────────

// Transactional outbox: a row is written in the same batch as the change it
// announces, so an email is queued only if the change itself was applied.
// event_key is UNIQUE, so the same event can never be queued twice. Drained
// by the Worker's scheduled() handler, alongside the booking auto-cancel.
`CREATE TABLE IF NOT EXISTS vp_outbox (
  id              TEXT    PRIMARY KEY,
  event_key       TEXT    NOT NULL UNIQUE,
  template        TEXT    NOT NULL,
  request_id      TEXT,
  to_email        TEXT    NOT NULL,
  to_name         TEXT,
  subject         TEXT    NOT NULL,
  payload         TEXT    NOT NULL,          -- JSON, rendered at send time
  status          TEXT    NOT NULL DEFAULT 'PENDING'
                          CHECK (status IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'CANCELLED')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 6,
  next_attempt_at TEXT    NOT NULL,
  locked_at       TEXT,
  last_error      TEXT,
  sent_at         TEXT,
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL
)`,

`CREATE INDEX IF NOT EXISTS idx_vp_outbox_due     ON vp_outbox (status, next_attempt_at)`,
`CREATE INDEX IF NOT EXISTS idx_vp_outbox_request ON vp_outbox (request_id)`,

// ───────────────────────────── Audit log ─────────────────────────────

// Append-only (UPDATE and DELETE are blocked by the triggers below). Covers
// admin sign-ins and failed attempts, every request / payment / venue /
// document change, branches, departments and settings — with the name the
// admin typed at sign-in.
`CREATE TABLE IF NOT EXISTS vp_audit_log (
  id                TEXT NOT NULL PRIMARY KEY,
  actor_kind        TEXT NOT NULL CHECK (actor_kind IN ('admin', 'requestor', 'system')),
  actor_name        TEXT,
  actor_email       TEXT,
  action            TEXT NOT NULL,
  entity_type       TEXT NOT NULL,
  entity_id         TEXT,
  request_reference TEXT,
  summary           TEXT NOT NULL,
  before_json       TEXT,
  after_json        TEXT,
  ip                TEXT,
  created_at        TEXT NOT NULL
)`,

`CREATE INDEX IF NOT EXISTS idx_vp_audit_entity  ON vp_audit_log (entity_type, entity_id)`,
`CREATE INDEX IF NOT EXISTS idx_vp_audit_created ON vp_audit_log (created_at)`,
`CREATE INDEX IF NOT EXISTS idx_vp_audit_ref     ON vp_audit_log (request_reference)`,

// ───────────────────────────── Counters & rate limits ─────────────────────────────

// Reference numbers. Incremented with an atomic UPSERT … RETURNING inside the
// submit batch, so simultaneous submissions can never get the same number.
`CREATE TABLE IF NOT EXISTS vp_counters (
  year       INTEGER NOT NULL PRIMARY KEY,
  last_value INTEGER NOT NULL DEFAULT 0
)`,

// The reference keeps rate-limit buckets in process memory. A Worker runs in
// many isolates, so they live in the database instead.
`CREATE TABLE IF NOT EXISTS vp_rate_limits (
  key      TEXT    NOT NULL PRIMARY KEY,
  count    INTEGER NOT NULL,
  reset_at TEXT    NOT NULL
)`,

// ───────────────────────────── Append-only triggers ─────────────────────────────

`CREATE TRIGGER IF NOT EXISTS vp_audit_log_no_update BEFORE UPDATE ON vp_audit_log
BEGIN SELECT RAISE(ABORT, 'vp_audit_log is append-only: UPDATE is not allowed'); END`,

`CREATE TRIGGER IF NOT EXISTS vp_audit_log_no_delete BEFORE DELETE ON vp_audit_log
BEGIN SELECT RAISE(ABORT, 'vp_audit_log is append-only: DELETE is not allowed'); END`,

// Money only moves after the venues team has handed the request to the
// office. This is the database half of the two-team split: the API checks the
// signed-in role, and this checks that the handover actually happened, so a
// payment can't be recorded against something the venues team is still
// holding — however it is written, console included.
//
// Only kind = 'PAYMENT' is gated. A REVERSAL or ADJUSTMENT corrects money that
// has already gone out, and must stay possible even after a request has been
// sent back to the venues team and sent_to_office_at cleared.
`CREATE TRIGGER IF NOT EXISTS vp_payments_require_handover BEFORE INSERT ON vp_payments
WHEN NEW.kind = 'PAYMENT' AND NOT EXISTS (
  SELECT 1 FROM vp_requests
   WHERE id = NEW.request_id AND sent_to_office_at IS NOT NULL
)
BEGIN SELECT RAISE(ABORT, 'This request has not been sent to the church office for payment yet'); END`,

`CREATE TRIGGER IF NOT EXISTS vp_payments_no_update BEFORE UPDATE ON vp_payments
BEGIN SELECT RAISE(ABORT, 'vp_payments is append-only: record a reversal or adjustment instead'); END`,

`CREATE TRIGGER IF NOT EXISTS vp_payments_no_delete BEFORE DELETE ON vp_payments
BEGIN SELECT RAISE(ABORT, 'vp_payments is append-only: record a reversal or adjustment instead'); END`,

`CREATE TRIGGER IF NOT EXISTS vp_ledger_no_update BEFORE UPDATE ON vp_ledger
BEGIN SELECT RAISE(ABORT, 'vp_ledger is append-only: UPDATE is not allowed'); END`,

`CREATE TRIGGER IF NOT EXISTS vp_ledger_no_delete BEFORE DELETE ON vp_ledger
BEGIN SELECT RAISE(ABORT, 'vp_ledger is append-only: DELETE is not allowed'); END`,

// ───────────────────── Payment requests: protected lifecycle ─────────────────────

`CREATE TRIGGER IF NOT EXISTS vp_requests_reference_permanent BEFORE UPDATE ON vp_requests
WHEN OLD.reference IS NOT NULL AND (NEW.reference IS NULL OR NEW.reference <> OLD.reference)
BEGIN SELECT RAISE(ABORT, 'Payment request references are permanent'); END`,

`CREATE TRIGGER IF NOT EXISTS vp_requests_no_delete_submitted BEFORE DELETE ON vp_requests
WHEN OLD.status <> 'DRAFT' OR OLD.reference IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'Submitted payment requests cannot be deleted'); END`,

`CREATE TRIGGER IF NOT EXISTS vp_requests_no_undraft BEFORE UPDATE ON vp_requests
WHEN OLD.status <> 'DRAFT' AND NEW.status = 'DRAFT'
BEGIN SELECT RAISE(ABORT, 'A submitted request cannot return to draft'); END`,

`CREATE TRIGGER IF NOT EXISTS vp_requests_final BEFORE UPDATE ON vp_requests
WHEN OLD.status IN ('REJECTED', 'CANCELLED') AND NEW.status <> OLD.status
BEGIN SELECT RAISE(ABORT, 'Rejected and cancelled requests are final'); END`,

`CREATE TRIGGER IF NOT EXISTS vp_requests_paid_via_correction BEFORE UPDATE ON vp_requests
WHEN OLD.status = 'PAID' AND NEW.status NOT IN ('PAID', 'PARTIALLY_PAID', 'APPROVED')
BEGIN SELECT RAISE(ABORT, 'A paid request can only change status through a payment correction'); END`,

// The whole state machine, mirroring src/vp/workflow.js. Even a hand-written
// UPDATE can't move a request somewhere the workflow doesn't allow.
`CREATE TRIGGER IF NOT EXISTS vp_requests_valid_transition BEFORE UPDATE ON vp_requests
WHEN NEW.status <> OLD.status AND NOT (
     (OLD.status = 'DRAFT'                AND NEW.status = 'SUBMITTED')
  OR (OLD.status = 'SUBMITTED'            AND NEW.status IN ('UNDER_REVIEW', 'INFORMATION_REQUIRED', 'APPROVED', 'REJECTED', 'CANCELLED'))
  OR (OLD.status = 'UNDER_REVIEW'         AND NEW.status IN ('INFORMATION_REQUIRED', 'APPROVED', 'REJECTED', 'CANCELLED'))
  OR (OLD.status = 'INFORMATION_REQUIRED' AND NEW.status IN ('UNDER_REVIEW', 'REJECTED', 'CANCELLED'))
  OR (OLD.status = 'APPROVED'             AND NEW.status IN ('PARTIALLY_PAID', 'PAID', 'CANCELLED'))
  -- Partly paid can still be cancelled: a booking sometimes falls through
  -- after a deposit has gone out. What is left of the commitment is released
  -- to the ledger; the deposit stays recorded as spent.
  OR (OLD.status = 'PARTIALLY_PAID'       AND NEW.status IN ('APPROVED', 'PAID', 'CANCELLED'))
  OR (OLD.status = 'PAID'                 AND NEW.status IN ('APPROVED', 'PARTIALLY_PAID'))
)
BEGIN SELECT RAISE(ABORT, 'Invalid status change'); END`

];

export default VP_DDL;
