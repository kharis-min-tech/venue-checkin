# Kharis Venue Check-in

A simple booking + gate check-in system for visits to the new building, running on
Cloudflare Workers with a D1 database.

- **Members** book a two-hour time slot in advance on the public form (`/`).
  Slots run 9am–5pm (9–11, 11–1, 1–3, 3–5), **30 people per slot**.
- **Security** use the staff dashboard (`/staff/`) to look people up, verify them,
  sign them in on arrival and out on departure, and add external visitors
  (contractors etc.) with an on-screen signature.
- **Workers & contractors** sign in to the health & safety register at `/workers`.
- **Venue uplift requisitions** at `/requisitions`: the request form is public
  (anyone can file a one-off or recurring spend request); the spend log, totals
  and approve/decline review sit behind an admin passcode. Every submission
  **emails the office** with the request details and a link straight to the
  admin review for it.
- **Venue payments** at `/venue-payments`: anyone who has booked an outside venue
  on the church's behalf can send the invoice in without an account, and follow it
  on a private link. The venues team vet it and the church office pay it, each
  behind their own passcode, at
  `/venue-payments/admin`, on a dashboard built from an append-only ledger.
- **CSV export** of everyone who booked / checked in over any date range, and of
  the requisitions spend log.

---

## 1. Install

```bash
npm install
```

## 2. Run locally

```bash
npm run db:init:local      # create the local database tables (first time only)
npm run dev                # starts http://localhost:8787
```

- Booking form:   http://localhost:8787/
- Staff dashboard: http://localhost:8787/staff/

Local passcodes and the session secret live in `.dev.vars`, which is git-ignored
and so not in this repo. Copy `.dev.vars.example` to `.dev.vars` and set your own
values for local development.

## 3. Deploy to Cloudflare

You only need to do steps a–c once.

**a. Log in** (opens a browser to authorise your Cloudflare account):

```bash
npx wrangler login
```

**b. Create the real database** and copy the `database_id` it prints into
`wrangler.jsonc` (replace `LOCAL_DEV_PLACEHOLDER`):

```bash
npx wrangler d1 create venue-checkin-db
```

**c. Set the production secrets** (you will be prompted to type each value):

```bash
npx wrangler secret put STAFF_PASSCODE                  # passcode for the staff dashboard
npx wrangler secret put SESSION_SECRET                  # any long random string
npx wrangler secret put REQUISITIONS_APPROVER_PASSCODE  # admin passcode for /requisitions review
npx wrangler secret put VENUE_PAYMENTS_PASSCODE         # /venue-payments: the venues team
npx wrangler secret put VENUE_PAYMENTS_OFFICE_PASSCODE  # /venue-payments: the church office

# Email (AWS SES) — so new requisitions are emailed to the office.
# These are the same IAM keys the kairos app uses for noreply@kharis.org.
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

The `/requisitions` request form itself is public (no passcode); only the spend
log and approvals use `REQUISITIONS_APPROVER_PASSCODE`.

If the AWS keys are not set, nothing breaks: requisitions still save, and the
Worker logs the email it would have sent instead of sending it.

**d. Create the tables in the live database, then deploy:**

```bash
npm run db:init:remote
npm run deploy
```

Wrangler prints your live URL (e.g. `https://venue-checkin.<your-subdomain>.workers.dev`).
Share `/` with members and `/staff/` with your security/admin team.

---

## The addresses it answers on

The Worker serves two custom domains, both listed under `routes` in
`wrangler.jsonc`:

| Host | |
|---|---|
| `church-office.kharis.org` | the address to give out |
| `visit-spurgeons-centre.kharis.org` | the old one, still answering |

The old one is kept deliberately. Private tracking links
(`/venue-payments/track/<token>`) and requisition links were emailed with that
host in them, and for a requestor the link **is** their access — there are no
accounts to fall back on. Dropping the route would lock those people out of
their own requests with no way back in.

Almost nothing in the code cares which host was used: links in emails are built
from the origin of the request that triggered them, so a page opened on either
domain sends links back to that same domain. The one exception is the cron,
which has no request to read a host from and falls back to
`VENUE_PAYMENTS_BASE_URL` — set to the new domain, so the daily reminder
points at the address we want people using.

**Adding another domain:** add it to `routes`, create the DNS record in the
Cloudflare dashboard, then `npm run deploy`.

**Retiring the old one:** only once nothing in anyone's inbox still points at
it. Tracking links do not expire, so that is a question about the oldest email
still in circulation, not about how long ago the switch happened.

---

## Updating an existing deployment

`schema.sql` only ever *creates* missing tables, so new columns need a migration
run once against each database that already exists:

```bash
npm run db:migrate:total-cost:local    # your local dev database
npm run db:migrate:total-cost:remote   # the live database
npm run deploy
```

`migrations/001_requisition_quantity_and_value_check.sql` adds the requisition
`quantity` and `value_checked` columns. On older databases missing those
columns, run `npm run db:migrate:local` or `npm run db:migrate:remote` first.
Running a migration twice fails with
`duplicate column name` — that just means it has already been applied.

---

## Everyday admin

**Change where requisitions are emailed:** edit `REQUISITION_NOTIFY_EMAIL` in
`wrangler.jsonc`, then `npm run deploy`.

**Change the staff passcode:** `npx wrangler secret put STAFF_PASSCODE` then `npm run deploy`.

**Add or remove a branch:** edit the list in `src/config.js`, then `npm run deploy`.

**Change slot times or the 30-person limit:** edit `SLOTS` / `CAPACITY` in `src/config.js`, then `npm run deploy`.

**Export today's sign-ins:** staff dashboard → *History & export* → pick the dates → *Download CSV*.

**Back up / inspect the database:**
```bash
npx wrangler d1 execute venue-checkin-db --remote --command "SELECT COUNT(*) FROM bookings"
npx wrangler d1 export venue-checkin-db --remote --output backup.sql
```

---

## Venue Payments

Everything lives under `/venue-payments` and `/api/vp/*`, in its own `vp_`-prefixed
tables and its own R2 bucket. It does not touch the booking, staff, workers or
requisitions features.

### What it does

- **The public form** (`/venue-payments/`) takes an invoice from a venue someone has
  booked for the church. No account: on submitting, the person gets a **private
  tracking link** (`/venue-payments/track/<token>`) — a 256-bit token in the path —
  which is also emailed to them. The same link shows progress, takes replies and
  documents, and lets them withdraw. A half-filled form is saved to that link.
  `/venue-payments/find/` emails someone all their links again; it gives the same
  answer whether or not it holds anything for the address.
- **The admin area** (`/venue-payments/admin`) is shared by two teams, who sign
  in at the same page with different passcodes. The passcode decides which team
  you are — there is no dropdown to pick from. Both see the dashboard, the
  queue, the ledger, the venue register and the audit log; what they can *do*
  differs, and neither can do the other's job:

  | | Venues team | Church office |
  |---|---|---|
  | Review, ask for information, approve, reject | yes | — |
  | Set the approved amount | yes | — |
  | Send it to the church office | yes | — |
  | Record a payment, reverse or adjust one | — | yes |
  | Send it back to the venues team | — | yes |
  | Edit venues and settings | yes | — |

  Every review, approval, payment and correction is recorded against the name
  typed at sign-in. By default nobody can approve a request submitted under
  their own name (a setting).
- **The handover is a deliberate step.** Approving says the booking is real and
  this is the amount owed; it does not release the money. The venues team then
  press **Send to the church office**, which is what tells the office there is
  something to pay — and what the database checks before it will accept one. A
  payment on a request that has not been handed over is refused by a trigger,
  not merely by the page. The office can **send it back with a reason** if
  something is wrong; nothing is cancelled and nothing is paid, and it waits
  with the venues team again.
- **Money is never overwritten.** A wrong payment is reversed or adjusted with a
  new line; both stay on the record. The audit log, the payments and the
  financial ledger are append-only in the database itself — triggers refuse an
  `UPDATE` or `DELETE`, so even the console can't quietly rewrite them.

### Setting it up

**1. Create the R2 bucket** that holds the invoices and supporting documents:

```bash
npx wrangler r2 bucket create venue-payments-files
```

**2. Set the two passcodes** for the admin area — new secrets, separate from the
staff and requisitions ones, and from each other:

```bash
npx wrangler secret put VENUE_PAYMENTS_PASSCODE         # the venues team
npx wrangler secret put VENUE_PAYMENTS_OFFICE_PASSCODE  # the church office
```

Give each team only its own. The passcode is the role, so someone who has the
venues passcode cannot record a payment whatever name they sign in under.

Rotating one signs out only that team: the session cookie carries a hash of the
passcode it was issued under, so the other team keep working.

`SESSION_SECRET` is reused for signing (under a different cookie name), so if the
rest of the app is already deployed there is nothing else to set.

**3. Check the variables** in `wrangler.jsonc`:

| Variable | Who it reaches | Currently |
|---|---|---|
| `VENUE_PAYMENTS_VENUES_EMAIL` | new requests, the daily reminder, send-backs | `venuebooking@kharis.org` |
| `VENUE_PAYMENTS_OFFICE_EMAIL` | requests handed over for payment | `Office@kharis.org` |

Both can also be changed from the admin **Settings** tab without a deploy, which
is the quicker way if the office address turns out to be a different one.
`VENUE_PAYMENTS_FINANCE_EMAIL` is kept as a fallback for the venues address so
an existing deployment doesn't go quiet mid-upgrade. `EMAIL_FROM` is shared with
the rest of the app and is unchanged.

**4. Create the tables**, then deploy:

```bash
npm run vp:migrate:local            # your local dev database
npm run vp:migrate:remote           # the live database
npm run vp:migrate:office:local     # the two-team handover, locally
npm run vp:migrate:office:remote    # the two-team handover, live
npm run deploy
```

The second migration is additive — five columns, an index and a trigger — and is
safe to run on a database that already holds requests. Nothing is rewritten, so
it cannot fail halfway. Requests already approved before it runs are treated as
still with the venues team, waiting to be sent over.

Run it once per database. SQLite has no `ADD COLUMN IF NOT EXISTS`, so a second
run stops with `duplicate column name` — which means only that it has already
been applied, and nothing has changed.

The same tables are in `schema.sql` (as `CREATE TABLE IF NOT EXISTS`), so a brand
new database gets all of it — the handover included — from `npm run db:init:remote`
and needs neither migration.

Without AWS keys nothing breaks: the Worker logs each email instead of sending
it, exactly as requisitions already does.

### Seeing it with data

```bash
npm run vp:demo -- --reset --months=24
```

About two years of venues, requests, approvals, payments and corrections, so the
dashboard has something to show. **It only ever writes to the local database** — it
refuses to run if you pass `--remote`.

### Everyday admin

**Change either team's email:** admin → *Settings* → *Venues team email* /
*Church office email*. Takes effect on the next email; no deploy.

**Change a passcode:** `npx wrangler secret put VENUE_PAYMENTS_PASSCODE` (venues)
or `VENUE_PAYMENTS_OFFICE_PASSCODE` (office), then `npm run deploy`. Only that
team signs in again.

**Find the work:** the queue has a chip for each team's pile — *With the church
office* is what the office owe a payment on; *Waiting to go to the office* is
approved work the venues team have not passed on yet, which is the list that
otherwise goes unwatched, because the requestor is waiting and nobody is acting.

**Send one to the office:** open it → *Send to the church office*. The office and
the requestor are both emailed, and the requestor's tracking page starts saying
the church office have it.

**Send one back:** open it → *Send back to the venues team*, with a reason. The
reason goes to the venues team and onto the request's history. Nothing is
cancelled and nothing is paid. One that has already been part-paid can't be sent
back — reverse the payment first.

**Let someone approve their own request:** admin → *Settings* → *Allow approving
your own request*. Off by default.

**Two venues turn out to be the same place:** admin → *Venues*. Near-duplicates are
flagged automatically; *Merge* keeps the history — every request and ledger line
follows to the venue you keep, and the old name stays as an alias so it matches
next time.

**Branches** come from `BRANCHES` in `src/config.js`, shared with the rest of the
app.

**Departments** are no longer asked for on the request form. The table, the
column and every department already recorded are untouched — older requests
still show theirs, and the admin → *Settings* list still manages them — but new
requests simply leave it empty. To bring the field back, restore the
`departmentId` block in `public/venue-payments/index.html` and its two lines in
`public/js/vp-form.js`; the server has always treated it as optional.

**Export:** every table and every chart has a CSV button, and the figures on the
dashboard are all clickable — each one opens the rows behind it.

**An email is stuck:** admin → *Settings* → *Emails waiting to go out*. Emails are
queued in the same transaction as the change that caused them and sent by the
one-minute cron, retrying with a back-off for about 16 hours. A failed one can be
put back in the queue from there.

---

## How it works (for developers)

| Path | What it is |
|------|-----------|
| `src/index.js` | The Worker: all `/api/*` routes + serves the static pages |
| `src/config.js` | Branches, slots, capacity, timezone |
| `src/util.js` | Time (Europe/London), sessions, CSV, reference codes |
| `src/mailer.js` | Sends email via AWS SES (same approach as the kairos app) |
| `src/req-notify.js` | The "new requisition" email to the office + its review link |
| `public/` | Booking form, staff dashboard, CSS/JS (served as static assets) |
| `schema.sql` | Database tables |
| `src/vp/` | Venue payments: services, the ledger/report engine, HTTP routes |
| `public/venue-payments/` | The request form, tracking page, lost-link page, admin |
| `migrations/` | One-off `ALTER TABLE`s for databases that already exist |

- Capacity is enforced atomically in SQL (a slot can never exceed 30, even under
  simultaneous bookings).
- The staff area is protected by a single shared passcode; a signed, HTTP-only
  session cookie keeps staff logged in for 12 hours.
- All times are handled in UK local time (`Europe/London`).
- The optional `total_cost_pence` is used for spend reporting when supplied.
  Otherwise the amount is `cost_pence * quantity`. Recurring amounts are per
  occurrence. Admins can edit or clear the total from the spend log.
- The office notification is sent from `ctx.waitUntil` after the response: the
  requisition is already saved, so SES being down can never turn a successful
  submission into an error for the person filling in the form.
- The email's review link (`/requisitions/?admin&ref=…`) opens the admin login
  and jumps to that requisition once the passcode is in. It grants no access by
  itself, so forwarding the email doesn't let anyone approve spend.
