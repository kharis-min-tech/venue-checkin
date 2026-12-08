/**
 * The URLs that go in emails.
 *
 * Requests made by a person can take the origin they came in on, so links work
 * on localhost, on a preview deploy and in production without configuration.
 * The daily reminder has no request behind it, so it falls back to
 * VENUE_PAYMENTS_BASE_URL in wrangler.jsonc.
 */

export function baseUrl(env, request) {
  if (request) {
    try {
      return new URL(request.url).origin;
    } catch {
      /* fall through */
    }
  }
  // Only reached when there is no request to read the host from — which in
  // practice means the cron, whose daily reminder would otherwise have no
  // links at all. Both domains serve the same Worker, so either works; this
  // is the one we want new emails to show.
  return (env.VENUE_PAYMENTS_BASE_URL || "https://church-office.kharis.org").replace(/\/$/, "");
}

/** The requestor's private link. Treat it as a secret: it IS their access. */
export const trackUrl = (base, token) => `${base}/venue-payments/track/${token}`;

/**
 * The admin deep link. Like the requisitions review link, it grants nothing on
 * its own — it opens the sign-in and jumps to that request once the passcode
 * is in, so a forwarded finance email can't approve anything.
 */
export const adminUrl = (base, reference) =>
  reference ? `${base}/venue-payments/admin/?ref=${encodeURIComponent(reference)}` : `${base}/venue-payments/admin/`;

export const findUrl = (base) => `${base}/venue-payments/find/`;
