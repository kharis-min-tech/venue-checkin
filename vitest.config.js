import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

/**
 * Tests run inside workerd, against a real D1 and a real R2 — the same engines
 * production uses. That matters here: the money rules in src/vp are enforced by
 * SQLite CHECK constraints, triggers and conditional statements inside
 * env.DB.batch(), none of which a mock would reproduce faithfully.
 *
 *   npm test
 *   npm test -- vp-money
 */
export default defineWorkersConfig({
  test: {
    include: ["test/**/*.test.js"],
    poolOptions: {
      workers: {
        singleWorker: true,
        // Every test file rebuilds the vp_ tables and empties the R2 bucket
        // itself (test/helpers.js, resetDatabase), from the same DDL the
        // migration is generated from, so the pool's own storage stacking is
        // redundant. It is also unreliable here: snapshotting an R2 write on
        // Windows aborts the run with "Isolated storage failed".
        isolatedStorage: false,
        miniflare: {
          compatibilityDate: "2025-06-01",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: { DB: "venue-checkin-test" },
          r2Buckets: ["VP_FILES"],
          bindings: {
            SESSION_SECRET: "test-session-secret-which-is-long-enough",
            VENUE_PAYMENTS_PASSCODE: "test-vp-passcode",
            VENUE_PAYMENTS_OFFICE_PASSCODE: "test-vp-office-passcode",
            VENUE_PAYMENTS_FINANCE_EMAIL: "finance@example.org",
            VENUE_PAYMENTS_BASE_URL: "http://localhost:8787",
            EMAIL_FROM: '"Test" <noreply@example.org>',
            AWS_REGION: "eu-west-2"
            // No AWS keys: src/mailer.js logs instead of sending, exactly as it
            // does on a developer machine.
          }
        }
      }
    }
  }
});
