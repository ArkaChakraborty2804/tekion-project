# Security notes

## Exposure

- The server binds `HOST`, default **`127.0.0.1`**. `loadConfig` refuses any non-loopback host unless
  `ALLOW_NON_LOOPBACK=1` **and** `OIDC_ISSUER` is set **and** `AUTH_TEST_BYPASS` is not set.
- The customer reply page and reply-link creation are **disabled whenever the bind is not loopback**. Making them
  reachable by customers needs a reviewed customer-facing authentication mechanism and a security review first.
  The capability link is a demo convenience, not that mechanism.
- Start the app only through `server.ts` (`npm run dev` / `npm start`). It owns the bind check and creates the runtime
  that route handlers use. Plain `next dev` / `next start` serve no data: every API route returns 503.
- No container, port publishing or tunnel config ships with the project. To reach it from another machine, use an
  SSH local port-forward (`ssh -L 8787:127.0.0.1:8787 host`), not a wider bind.

## Public demo mode (owner-accepted exception)

`DEMO_PUBLIC=1` exists for the hackathon demo on Render, by explicit decision of the project owner (2026-12-02).
It allows a public bind **without staff login**, demo identities and the customer pages. Anyone with the URL can:
- use the staff console as any demo role, including approving and sending messages and the demo controls;
- use the DMS Simulator to send events to TekOrbit;
- open a customer page with a valid link.

Safeguards in this mode:
- It refuses to start without a persistent Postgres (`DATABASE_URL`).
- Every page shows a "Public demo · synthetic data only" banner and is marked `noindex`.
- Customer links expire within 24 hours.
- Responses carry HSTS, and the host (Render) terminates TLS.
- Rate limits key on the client IP from the trusted proxy (`TRUST_PROXY=1`).
- Only synthetic data is seeded; real emails go only to addresses typed in for the demo.

**With Sign in with Google (`GOOGLE_CLIENT_ID` set, decided 2026-12-03):** the anonymous demo identities switch off
automatically. Visitors sign in with Google; the server verifies the ID token against Google's keys (issuer, audience,
expiry, verified email) and issues its own session (random 256-bit token, `HttpOnly; Secure; SameSite=Lax` cookie, only
its SHA-256 stored, 7 days). State-changing sign-in calls also check `Origin`. A person's profile shows only cars whose
DMS customer email matches their Google email. **Accepted demo risk:** every signed-in person may open the dealer
console as a group admin of the synthetic dealer group. The DMS Simulator stays open (synthetic data only).

**Kill switch:** remove `DEMO_PUBLIC` (or suspend the Render service). Before any real data, replace this mode with staff
OIDC (for example Auth0) and reviewed customer authentication.

## Staff authentication

| Mode | How | When |
|---|---|---|
| OIDC (real) | `Authorization: Bearer <JWT>`; RS256 only; verified against `OIDC_JWKS_URL` with issuer, audience, `exp`, `nbf`; `sub` must match a row in `users` | Any shared deployment |
| Fail-closed | No `OIDC_ISSUER` and no bypass: every staff request is 401 | Default if not configured |
| Dev bypass | `AUTH_TEST_BYPASS=1`: `X-Dev-User: <seeded sub>` header. Loopback only. `DEV_TOOLS=1` also requires it | Local demo only |

Authorization is a role × action matrix (`lib/server/auth.ts`) plus rooftop scoping on every query. Analysts and support
never receive customer names, phone numbers, drafts or message bodies. Approvers cannot approve their own edit
(four-eyes rule).

## Machine callers

- `/webhooks/tekion`: HMAC-SHA256 over `timestamp.body`, 300 s tolerance, constant-time compare, idempotent on event
  id, rate limited. The Tekion signing scheme is an **assumption**: partner docs were not available. Replace it with
  Tekion's real scheme when you onboard.
- DMS write-back (outbound, `lib/server/dms.ts`): requests to `DMS_WRITEBACK_URL` are signed the same way with
  `DMS_WRITEBACK_SECRET` (32+ characters, required whenever a URL is set).

## Data handling

- **Database.** With `DATABASE_URL` set (Neon), every connection uses TLS (`sslmode=require` in the connection
  string). The URL is a secret: it lives only in `.env` and is never logged. Without it, an embedded Postgres (PGlite)
  under `DATA_DIR` is used, for local development only. Append-only triggers protect `audit_log` and `consents`.
- **Email.** `EMAIL_MODE=preview` (default) renders and stores emails without sending. `EMAIL_MODE=smtp` sends through
  an SMTP account over STARTTLS; for Gmail use an app password, never the account password. Addresses on reserved test
  domains (`example.*`, `*.test`, `*.invalid`) are never emailed, so the synthetic customers cannot cause real mail.
  Staff can preview a sent email (`/api/messages/:id/email`, PII role only); the stored copy has the Garage link token
  replaced by `link-redacted`, because link tokens exist only as hashes at rest.
- **Unsubscribe.** Every email carries RFC 8058 one-click unsubscribe headers and a footer link. The token is an HMAC of
  tenant and customer (no expiry, as unsubscribe links must keep working). It revokes marketing and service consent;
  safety notices continue. The endpoint follows the same customer-page gate as the Garage (see Exposure).
- **Journey links end with the journey.** When an ownership is sold or closed, every capability link for it is
  revoked and pending drafts are withdrawn, so a previous owner never sees the car's new data.

- Phone and email are matched via HMAC (`HMAC_SECRET`) hashes. Raw values are stored for sending (synthetic in the demo).
- **Third-party AI vendor.** With `AI_PROVIDER=gemini`, data leaves the machine for Google:
  - PII-redacted text: replies, garage questions, technician stories for embeddings.
  - Grounded facts: vehicle, mileage, services, costs. No name, phone or email.
  - **Customer photos and audio, sent as-is**. Images have EXIF/GPS stripped first. Media can contain faces,
    plates or voices that redaction cannot remove.

  Get a data-processing agreement and choose the vendor's no-training / zero-retention tier before using real
  customer data. With `AI_PROVIDER=off`, nothing is sent.
- API keys live only in `.env`. They go in request headers (`x-goog-api-key`), never in URLs.
  Provider errors carry only the HTTP status, so a key can never appear in an error or log. The `ai_calls` ledger
  stores capability, prompt id, model, a hash of the input (not the prompt), the validated output, latency and
  validation result.
- The model cannot lower a rules urgency floor or clear a safety flag. Critical faults always get the fixed template.
- Uploads: type is decided by magic bytes (JPEG/PNG/WebP, MP3/MP4/WAV/WebM/Ogg), size caps apply, and JPEG EXIF/GPS
  is stripped. Files are served to staff with `Content-Security-Policy: sandbox`. Images are kept 90 days and audio
  30 days, then purged.
- Audit log: append-only (DB triggers) and hash-chained. Check it with `npm run audit`.
- Security headers on every response: `nosniff`, `X-Frame-Options: DENY`, `no-referrer`, CORP `same-origin`.
  API responses carry CSP `default-src 'none'` (`lib/api/http.ts`). Pages get a per-request nonce CSP from `proxy.ts`
  (`script-src 'self' 'nonce-…' 'strict-dynamic'`; `style-src` allows inline styles for React style attributes; dev mode
  adds `'unsafe-eval'` for React's dev tooling).
- Next.js telemetry is disabled by `server.ts` and the build script.
- Secrets: `.env` is gitignored and mode 600. `npm run init` generates random values and never prints them. No
  credential appears in any committed file.

## Before any non-local use

1. Wire OIDC to the dealer-group IdP and remove `AUTH_TEST_BYPASS`/`DEV_TOOLS` from the environment.
2. Choose and review a customer authentication mechanism for the reply page **and the Digital Garage**
   (`/garage/:token`, `/api/garage/*`). Both use the same capability link, which is a demo stand-in, not reviewed
   customer auth. They are disabled on any non-loopback bind and rate limited.
3. Sign a DPA with the AI vendor and enable zero data retention, or keep `AI_PROVIDER=off`.
4. Replace the assumed Tekion HMAC scheme with the partner's documented one.
5. Put TLS in front, move SQLite to Postgres with RLS, and move secrets to a secret store.
