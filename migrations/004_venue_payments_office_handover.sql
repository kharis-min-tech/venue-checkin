-- Venue Payments: the handover from the venues team to the church office.
--
-- For databases that already ran 003. A brand new database gets all of this
-- from schema.sql instead, so this migration is only ever needed once, on an
-- existing deployment. 003 itself is frozen: it is the record of what has
-- already run, and adding these columns there as well would hand a fresh
-- database the same column twice.
--
-- Why a stage and not a status: 'SENT_TO_OFFICE' would have to go into the
-- CHECK constraint on vp_requests.status, and SQLite cannot alter a CHECK
-- without rebuilding the entire table — moving every row, then recreating
-- fourteen indexes and six triggers, on a table that holds the append-only
-- financial record and that four other tables hold foreign keys into. These
-- columns do the same job with an ALTER TABLE that cannot fail halfway.
--
-- "With the church office" therefore means:
--     status = 'APPROVED' AND sent_to_office_at IS NOT NULL
--
-- Run once per database:
--   npm run vp:migrate:office:local
--   npm run vp:migrate:office:remote
--
-- Running it twice fails with "duplicate column name" — that only means it
-- has already been applied.

ALTER TABLE vp_requests ADD COLUMN sent_to_office_at TEXT;
ALTER TABLE vp_requests ADD COLUMN sent_to_office_by TEXT;
ALTER TABLE vp_requests ADD COLUMN returned_at       TEXT;
ALTER TABLE vp_requests ADD COLUMN returned_by       TEXT;
ALTER TABLE vp_requests ADD COLUMN returned_reason   TEXT;

-- The office queue: approved, handed over, not yet fully paid. Partial so it
-- stays small — it indexes the handful of requests actually waiting for money,
-- not the whole table.
CREATE INDEX IF NOT EXISTS vp_requests_with_office
  ON vp_requests (sent_to_office_at)
  WHERE sent_to_office_at IS NOT NULL AND status IN ('APPROVED', 'PARTIALLY_PAID');

-- Money only moves after the handover. The API checks the signed-in role;
-- this checks that the handover actually happened, so a payment cannot be
-- recorded against a request the venues team is still holding, however it is
-- written. Only kind = 'PAYMENT' is gated: a REVERSAL or ADJUSTMENT corrects
-- money that has already gone out and must stay possible even after a request
-- has been sent back and sent_to_office_at cleared.
CREATE TRIGGER IF NOT EXISTS vp_payments_require_handover BEFORE INSERT ON vp_payments
WHEN NEW.kind = 'PAYMENT' AND NOT EXISTS (
  SELECT 1 FROM vp_requests
   WHERE id = NEW.request_id AND sent_to_office_at IS NOT NULL
)
BEGIN SELECT RAISE(ABORT, 'This request has not been sent to the church office for payment yet'); END;
