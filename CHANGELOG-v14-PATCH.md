# TIVO ONE v14 patch notes

- Preserved the existing frontend UI and Admin Console files; no UI redesign was applied.
- Removed browser-side NASA DEMO_KEY handling and direct NASA fetch fallback.
- Routed allowlisted NASA/science API requests through the backend proxy only.
- Added a local-only NASA test endpoint override restricted to `http://127.0.0.1:3000` or `http://localhost:3000` via the `nasaApiBase` query parameter.
- Backend now rejects non-HTTPS and non-allowlisted proxy targets, ignores browser-supplied API keys, injects `NASA_API_KEY` from server environment, and returns HTTP 503 if the server key is missing.
- Removed the Render Blueprint managed PostgreSQL database declaration. Existing `DATABASE_URL` and other secrets are marked `sync: false` to avoid replacing current values during Blueprint synchronization.
- Deployment instructions emphasize preserving the existing Production PostgreSQL connection and testing through Firebase Hosting Preview before Production rollout.

Validation performed: backend `node --check`; frontend inline script `node --check`; Render YAML parse and assertions for no managed database declaration and preserved environment secrets.

Not performed: live Render deployment, live database migration, Firebase Hosting deployment, or production end-to-end verification.

## Final review fixes (2026-12-01)
- Corrected the Admin System Health NASA label: an unconfigured server key is now shown as `Server Key Not Configured`, not `DEMO_KEY Fallback`.
- Allowed the documented local-only NASA test override on ports 3000 and 3001, matching the isolated local test server port used during verification.
- Kept the NASA proxy HTTPS-only for all upstream hosts except the exact `api.open-notify.org` host, which is HTTP-only and carries no API key; the exception remains constrained to the exact hostname allowlist.
- Added `sync: false` declarations for the AI provider/model environment variables in `render.yaml` so Blueprint synchronization does not replace existing AI credentials/configuration.
- Revalidated backend JavaScript syntax, both frontend inline scripts, Render YAML, absence of a managed database resource, and absence of `.env`/key files in the package.

Still not performed: live Render deployment, production database migration, Firebase deployment, or live production end-to-end testing. Do not deploy the Render Blueprint until the existing Render service/environment and additive database schema changes have been reviewed against the live service.

## v14 final preflight package update

- Added `scripts/preflight.mjs` so Termux can run one local syntax/configuration preflight command instead of manually checking each HTML/JS file.
- Completed `backend/.env.example` coverage for every `process.env` variable referenced by the backend, including audio/image provider overrides.
- Expanded Burmese deployment notes to clarify that Firebase Hosting Preview Channels are not isolated from the hard-coded Production Render API. Preview UI checks must not run Admin/billing/credit/write operations; safe end-to-end testing requires a separate staging backend and database.
- Added explicit npm audit caution: do not use `npm audit fix --force` without compatibility testing.
- Local preflight result: 7/7 checks passed (backend syntax, both frontend inline scripts, Firebase JSON, no Render database resource, environment example coverage, no local `.env` in bundle).
- No Production Firebase, Render service, or database was modified by this package update.
