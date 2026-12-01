# TIVO ONE + VORTEX CORE — production integration starter

## What is included
- `frontend/tivo-one.html`: supplied TIVO ONE frontend baseline.
- `frontend/vortex-core.html`: supplied VORTEX CORE admin frontend baseline.
- `backend/server.js`: Node.js API foundation with PostgreSQL, Firebase ID-token verification, registration-only six-digit Gmail OTP (Resend), AI proxy, support tickets, credit ledger, payment-order review, admin session, user/order listing, and Firebase push endpoint.
- `.env.example`: server-only configuration template.

## Important truth about the current screenshot
The screenshot is a local HTML preview. A browser preview cannot create real Google sign-in, persistent multi-device accounts, real AI generation, remote push, or verified payments by itself. Those require a deployed backend and real provider credentials. This bundle does not claim those services are already live.

## Run the API
1. Install Node.js 20+ and PostgreSQL.
2. `cd backend && npm install`
3. Copy `.env.example` to `.env` and fill the server-side secrets.
4. Configure a Firebase project: enable Google sign-in, create a service account, and set `FIREBASE_SERVICE_ACCOUNT_JSON`.
5. Set `DATABASE_URL`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `RESEND_API_KEY`, `OTP_FROM_EMAIL`, a long random `OTP_SECRET`, `AI_API_KEY`, `AI_MODEL`, `ADMIN_PASSWORD_HASH`, and a long random `ADMIN_JWT_SECRET`. The sender domain must be verified with Resend.
6. `npm start`
7. Check `GET /api/health`.

## Registration-only Gmail OTP setup
- This bundle adds `POST /api/auth/register/send-otp`, `POST /api/auth/register/verify-otp`, and `POST /api/auth/register/complete`.
- The flow sends a six-digit code by Resend, expires it after five minutes, enforces a 60-second resend delay and five incorrect attempts, and stores only a keyed HMAC hash in PostgreSQL.
- Successful verification returns a short-lived registration ticket. The completion route creates an email-verified Firebase Authentication user with Firebase Admin and returns a Firebase custom token. The browser exchanges that token with Firebase Web Auth.
- In `frontend/tivo-one.html`, set `window.TIVO_API_BASE` to the deployed API origin if the frontend and API are on different origins. Replace `PASTE_FIREBASE_WEB_API_KEY` and `PASTE_FIREBASE_WEB_APP_ID` in `window.TIVO_FIREBASE_CONFIG` with the public Web App config from Firebase Console > Project settings. These are public client config values; never paste service-account JSON into the HTML.
- Add the frontend origin to `CORS_ORIGINS`. Configure HTTPS in production. Do not expose `OTP_SECRET`, `RESEND_API_KEY`, or the Firebase service account to the browser.
- The Gmail OTP flow is for registration only. The Google OAuth button and other existing auth placeholders are not made live by this OTP change; configure their separate Firebase Web SDK flow before launch.

## API routes provided
- `GET /api/health`
- `POST /api/auth/register/send-otp` (registration-only Gmail OTP send)
- `POST /api/auth/register/verify-otp` (registration-only Gmail OTP verify)
- `POST /api/auth/register/complete` (creates Firebase Auth user after OTP verification; returns custom token)
- `GET /api/auth/me` (Firebase ID token)
- `GET /api/credits` (Firebase ID token)
- `POST /api/devices/register` (Firebase ID token; FCM device-token registration)\n- `POST /api/support/tickets` (Firebase ID token)
- `POST /api/billing/orders` (Firebase ID token; pending until reviewed)
- `POST /api/ai/chat` (Firebase ID token; AI key stays server-side)
- `POST /api/admin/session`
- `GET /api/admin/users` (admin JWT)
- `GET /api/admin/orders` (admin JWT)\n- `GET /api/admin/support` (admin JWT)
- `POST /api/admin/orders/:id/review` (admin JWT)
- `POST /api/admin/push` (admin JWT; requires Firebase Admin)

## Remaining provider setup before production
- Frontend auth screens must be configured with the Firebase Web SDK config and must pass Firebase ID tokens to the API.
- Frontend AI/chat controls must call `/api/ai/chat`; remove any browser-side provider keys.
- Register FCM device tokens into a `user_devices` table/API before remote push can target devices. The push route is intentionally not considered live until device registration is implemented.
- Payment providers (KBZPay/Wave/Visa) require merchant onboarding and their official checkout/webhook credentials. Do not auto-approve from a screenshot or user-submitted receipt alone. Current API creates pending orders and supports admin review; it is not a payment gateway integration.
- Image/video generation requires a chosen provider and provider-specific API contract, job polling, storage, moderation, and billing. No provider credentials or contract were supplied, so no fake generator has been added.
- Google OAuth web client config and Firebase project details must be supplied by the owner.
- Configure HTTPS, backups, database migrations, monitoring, and secret rotation before public launch.

## Security notes
- Do not commit `.env`.
- Do not place service-account JSON, AI API keys, JWT secrets, or payment secrets in HTML.
- Use a unique strong admin password. Do not use the old sample/default passcode.
- Set exact `CORS_ORIGINS`; do not use wildcard origins with credentials.
- Add device-token registration and cleanup before enabling FCM push in production.
