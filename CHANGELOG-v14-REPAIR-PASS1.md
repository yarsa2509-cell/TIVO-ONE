# TIVO ONE v14 — Repair Pass 1

## Changes made
- Added `science.nasa.gov` to the backend's exact NASA proxy allowlist and frontend proxy allowlist.
- Added NASA Science APOD fallback when the keyed NASA APOD endpoint fails. The fallback maps `hdurl` to the image source and keeps the article permalink separately.
- Enabled the existing server-backed Messenger media fields in the active `window.sendDMMessage` flow (image/video/audio/file/location payloads supported by the existing API schema).
- Preserved server-backed message loading for media type, media data, filename, location, and reply metadata.
- Updated Messenger image/video preview sizing to preserve full aspect ratio (`object-fit: contain`) rather than crop media.
- Removed the rotating, simulated AI “thinking phase” timer in the primary AI send flow. The status now reflects provider connection and switches to answer-writing when real tokens arrive.

## Validation performed
- `node --check backend/server.js`: PASS
- Inline JavaScript syntax check in `frontend/tivo-one.html`: PASS
- No production deployment performed.

## Important limits / remaining verification
- This pass does not prove the live Render service has deployed these changes.
- Messenger media uses the existing Postgres `media_data` field and existing 16,000,000-character API limit; this is not a Firebase Storage integration. Large files are rejected by the frontend before upload.
- AI provider progress is limited to real request/response states and streamed output tokens. Provider-side hidden reasoning is not exposed.
- The 30-language selector exists, but a full translation audit of every visible string in all 30 languages is not completed in this pass.
- Admin panel source was retained unchanged; admin-side end-to-end tests require a live authenticated admin session and production-like backend.
- Production database and live site were not modified.
