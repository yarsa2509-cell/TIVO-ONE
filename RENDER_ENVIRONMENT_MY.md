# Render Environment Variables — TIVO ONE V14

Set secrets only in Render → your Web Service → Environment. Do not put values in HTML, GitHub, ZIP files, screenshots, or chat.

## Required for the core application
- `DATABASE_URL` — existing production PostgreSQL connection. **Keep the current value unchanged.**
- `FIREBASE_SERVICE_ACCOUNT_JSON` — Firebase Admin service-account JSON, stored as one Render secret.
- `CORS_ORIGINS` — comma-separated exact origins, including the production Firebase Hosting domain and the active preview domain.
- `ADMIN_USERNAME`
- `ADMIN_PASSWORD_HASH` — bcrypt hash, not a plain-text password.
- `ADMIN_JWT_SECRET` — long random secret (at least 32 characters).

## AI chat (OpenAI-compatible Chat Completions API)
- `AI_PROVIDER` — informational provider label (for example `openai` or `groq`).
- `AI_API_KEY` — provider key.
- `AI_BASE_URL` — API base URL ending in `/v1` (for example `https://api.openai.com/v1`).
- `AI_MODEL` — chat model name supported by that provider.
- Optional `AI_VISION_MODEL` — vision-capable model name if image input is used.

## Image generation
- `AI_IMAGE_API_KEY` — optional separate image key; if omitted, the backend reuses `AI_API_KEY`.
- `AI_IMAGE_BASE_URL` — optional separate base URL; if omitted, the backend reuses `AI_BASE_URL`.
- `AI_IMAGE_MODEL` — image model supported by that provider (default in code: `gpt-image-1`).

## Audio
- `AI_AUDIO_API_KEY` — optional separate audio key; if omitted, the backend reuses `AI_API_KEY`.
- `AI_AUDIO_BASE_URL` — optional separate base URL; if omitted, the backend reuses `AI_BASE_URL`.
- `AI_AUDIO_MODEL` — transcription model (default is selected based on Groq/OpenAI-compatible base URL).
- `AI_TTS_MODEL` — optional speech-generation model (default in code: `gpt-4o-mini-tts`).

## NASA
- `NASA_API_KEY` — optional for NASA endpoints that require a key. The NASA Science APOD fallback endpoint does not require this key.
- The backend only proxies hosts in its explicit NASA allowlist.

## Email OTP (only if email registration is enabled)
- `RESEND_API_KEY`
- `OTP_FROM_EMAIL`
- `OTP_SECRET`

## Verify without exposing secrets
After Render redeploys, open:
`https://tivo-one.onrender.com/api/system/config-status`

This endpoint reports only true/false readiness flags. It never returns secret values. It does not prove that a provider key is valid or that a model is enabled; make a real signed-in request to test each provider.

Also check:
- `https://tivo-one.onrender.com/api/nasa/status`
- `https://tivo-one.onrender.com/api/health` (if this route is enabled in this build)

## Important
- Do not add `DATABASE_URL` again or change its existing value.
- Do not create a new database or run destructive migrations.
- Render environment changes require a service redeploy/restart.
- Firebase browser configuration belongs in the frontend's Firebase config; the service-account JSON is server-only.
- This code currently uses OpenAI-compatible `/chat/completions`, `/images/generations`, `/audio/transcriptions`, and `/audio/speech` routes. A provider that does not implement those compatible routes will need a provider-specific adapter; adding its key alone is not enough.
