# Smaran

**Tomorrow's work, done today.** Smaran is a multilingual agent that turns everyday chores into done work: tell it what you've been putting off — type it, upload a bill photo/PDF or record a voice note — and it understands the messy input, plans the next step and drafts the boring reply in your language.

Built solo for the **Sarvam Year-End Hackathon 2026** — **Resolution 05 · Stop Procrastinating**: *“Build an agent that gets everyday tasks done for you.”* (Dec 25–30, 2026).

**Live demo:** [https://kal-ka-kaam.onrender.com/](https://kal-ka-kaam.onrender.com/)

> **Status:** text, bill photo/PDF and voice-note inputs run end-to-end on Sarvam 105B, Document AI (Vision Extract), Saaras v4, Mayura Translate and Sarvam's latest TTS model — with `.ics` calendar export, reminder scheduling, snooze, voice nudges, full UI localization across English + 10 Indian languages, per-session rate limits, a credits-exhausted circuit breaker and banner, a live Docker deploy on Render and GitHub Actions CI.

---

## What works today

- Single-screen responsive web app at `/` — no signup, no framework, no build step.
- Anonymous workspace scoped by an `httpOnly` cookie; optional contact fields.
- **Type** a chore (up to 4,000 characters) in English, Hinglish, Hindi or other Indian scripts.
- **Photo / PDF** upload (PNG, JPEG, TIFF, PDF; up to 10 MB) — Sarvam **Vision Extract** (`sarvam-vision-v1`) reads the vendor, amount, due date, reference number and action required, then shows what it read with per-field confidence.
- **Voice note** — record up to 30 seconds in the browser or upload audio (WAV, MP3, M4A, OGG/WebM, FLAC; up to 10 MB) — **Saaras v4** (`saaras:v4`) transcribes it, auto-detects the language, and the transcript is shown alongside the plan.
- Three one-click demo inputs: an electricity bill photo, a LIC renewal voice note and a landlord message in Hinglish.
- **Sarvam 105B** turns the input (text, transcript or extracted document fields) into a structured plan: title, category, language, deadline, amount, vendor, steps and optional ready-to-use drafts.
- Live progress: the UI streams stage changes plus "Listening to your voice note…" / "Reading your document…" updates as the job runs, then renders the task card with steps, copyable drafts and mark done / undo.
- **Calendar export** — download an RFC 5545 `.ics` file with the deadline and four `VALARM` reminders (T-7d, T-1d, T-2h, T-0) from the task card.
- **Voice nudge** — generate a short spoken reminder in the task/UI language using Sarvam's latest TTS model, play it inline and download the audio. Generated audio is cached by content hash so repeats don't re-bill.
- **Reminders & snooze** — deadline reminders are scheduled automatically (quiet hours 22:00–07:00 IST respected), the task card shows the next reminder, snooze (1 hour / till tomorrow) reschedules it, and due reminders arrive over SSE as an in-app toast (plus a system notification when permitted).
- **Full UI localization** — English + 10 Indian languages (`hi-IN`, `bn-IN`, `ta-IN`, `te-IN`, `gu-IN`, `kn-IN`, `ml-IN`, `mr-IN`, `pa-IN`, `od-IN`), including task translation via Mayura.
- **Rate limits & credits resilience** — sliding-window limits per anonymous session (60 API requests/min, 10 heavy jobs/hour) return a localized `429` with `Retry-After`; any upstream Sarvam `402` trips a 5-minute credits guard that fails new heavy work fast with a friendly `402` and shows a localized "Sarvam credits are exhausted" banner in the UI (cached translations and nudges stay available). See [Limits & credits resilience](#limits--credits-resilience).
- Graceful degraded mode:
  - if Sarvam is unavailable, a deterministic fallback plan is shown and clearly marked;
  - if a voice note or document cannot be read, the task still completes with a safe plan and quick clarifying questions instead of failing.
- Upload bytes are validated by magic bytes (never by client type/filename), stored under a random filename, and kept out of git.
- SQLite persistence via Node's built-in `node:sqlite` at `data/kk.db` (gitignored); existing databases migrate additively on startup.

---

## Quick start

**Requirements:** Node.js **24+** (runs `.ts` files directly and ships `node:sqlite`), npm, and a Sarvam API subscription key.

```bash
git clone https://github.com/dhruvgarg23/kal-ka-kaam.git
cd kal-ka-kaam
cp .env.example .env        # then set SARVAM_API_KEY in .env
npm install
npm start                   # http://localhost:3000
```

There is no build step. `npm start` runs `node src/server.ts`.

| Script | What it does |
|---|---|
| `npm start` | Start the server on `http://127.0.0.1:3000` |
| `npm run dev` | Same, with `node --watch` auto-restart |
| `npm test` | 102 tests with `node --test` (offline, in-memory SQLite, fake Sarvam clients) |
| `npm run typecheck` | `tsc --noEmit` |

Without `SARVAM_API_KEY`, text inputs still produce a deterministic fallback plan; voice/document uploads end in a guided fallback instead of failing. Both are marked degraded.

### Configuration

Environment variables are loaded from `.env` in the repo root (existing environment variables win).

| Variable | Default | Notes |
|---|---|---|
| `SARVAM_API_KEY` | — | Required for real planning, transcription and extraction. Never committed. |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Server bind address. Use `HOST=0.0.0.0` in containers. |
| `NODE_ENV` | `development` | `production` enables secure cookies unless overridden. |
| `COOKIE_SECURE` | `false` | Set `true` behind HTTPS; set `false` for plain-HTTP local Docker runs. |
| `DATABASE_PATH` | `data/kk.db` | SQLite file; created automatically. |
| `UPLOAD_DIR` | `uploads` | Where uploaded voice notes and documents are stored (created automatically). |
| `SARVAM_CHAT_MODEL` | `sarvam-105b` | Sarvam chat model for planning. |
| `SARVAM_STT_MODEL` | `saaras:v4` | Sarvam speech-to-text model. |
| `SARVAM_VISION_MODEL` | `sarvam-vision-v1` | Sarvam Document AI (Vision Extract) model. |
| `SARVAM_TRANSLATE_MODEL` | `mayura:v1` | Sarvam Mayura translation model. |
| `SARVAM_TTS_MODEL` | — | TTS model enabled for your Sarvam account (required for voice nudges). |
| `SARVAM_TTS_SPEAKER` | — | Default voice for voice nudges. |
| `SARVAM_TTS_VOICES` | — | Optional JSON map of per-language voices, e.g. `{"hi-IN":"<voice-id>"}`. |
| `SARVAM_REASONING_EFFORT` | `low` | `off`, `low`, `medium`, `high`. |
| `SARVAM_TEMPERATURE` | `0.2` | Lower is more consistent for structured output. |

---

## Sarvam usage

| Sarvam product | Where it is used | Model / API |
|---|---|---|
| **Token Factory** | Planning: turns messy chores into structured steps and drafts | Sarvam 105B via `POST /v2/chat/completions` |
| **Document AI** | Reads bill photos and PDFs into typed fields with confidence | Vision Extract via `POST /doc-ai/v1/job/extract` |
| **Saaras** | Transcribes voice notes and detects the language | `saaras:v4` via `POST /speech-to-text` |
| **Mayura** | Translates plans, steps, drafts and questions across 11 languages | `mayura:v1` via `POST /translate` |
| **Sarvam's latest TTS model** | Speaks short reminders as voice nudges | `POST /text-to-speech`, model/voice from env |

- **Sarvam 105B** (`POST /v2/chat/completions`, strict JSON-schema response format) produces the structured task plan from text, a voice transcript or extracted document fields. The adapter validates output, repairs invalid JSON once, retries transient 429/5xx errors and fails fast with actionable hints on auth/credit errors.
- **Sarvam Vision Extract / Document AI** (`sarvam-vision-v1`, `POST /doc-ai/v1/job/extract`) runs an async extraction job on bill photos and PDFs with a typed schema (`document_type`, `vendor`, `amount_rupees`, `due_date`, `reference_number`, `action_required`, `summary`), polls job status, then reads normalized fields and per-field confidence from the results.
- **Saaras v4** (`saaras:v4`, `POST /speech-to-text`, `mode=transcribe`, `language_code=unknown`) transcribes voice notes up to 30 seconds and auto-detects the language. Longer audio is not chunked; the UI limits recordings to 30 seconds.
- **Mayura** (`mayura:v1`, `POST /translate`, `mode=modern-colloquial`) translates generated plans, steps, drafts and clarifying questions across English + 10 Indian languages (`hi-IN`, `bn-IN`, `ta-IN`, `te-IN`, `gu-IN`, `kn-IN`, `ml-IN`, `mr-IN`, `pa-IN`, `od-IN`).
- **Sarvam's latest TTS model** (`POST /text-to-speech`) turns short per-language nudge templates into spoken reminders. The model and voice are configured through `SARVAM_TTS_MODEL` / `SARVAM_TTS_SPEAKER` (or `SARVAM_TTS_VOICES`) and are never hardcoded; audio is cached by content hash and streamed from `/api/nudges/:id/audio`.

All calls use the `api-subscription-key` header from server-side env only. Upstream errors are mapped into the app's error envelope; `402` out-of-credits fails fast with a clear hint.

---

## Limits & credits resilience

Limits are enforced in memory per anonymous workspace/session (the `kk_sid` cookie), so one noisy visitor cannot burn the shared Sarvam quota for everyone.

| Bucket | Limit | Applies to |
|---|---|---|
| General API requests | **60 / minute** per session | Every `/api/*` request that resolves a workspace |
| Heavy jobs | **10 / hour** per session | `POST /api/inputs` (new text/photo/PDF/voice plan) and uncached `POST /api/tasks/:id/nudges` |

- **429 Too Many Requests** includes a `Retry-After` header (seconds) and the envelope `{ "error": { "status": 429, "code": "rate_limited" | "heavy_limit", "retryAfter": "60", "message": "...", "hint": "..." } }`. Cache hits (repeated nudges, translated views) and read endpoints do not consume heavy quota.
- **402 Credits guard** — when any Sarvam call (planning, transcription, extraction, translation, TTS) returns `402`, the app opens a 5-minute circuit breaker. New heavy/translation calls then fail fast with `402`, `code: "credits_exhausted"`, `Retry-After`, message `Sarvam credits are exhausted.` and hint `Top up your Sarvam credits on Indus, then try again.` without calling Sarvam again. Cached nudges/translations still serve.
- **UI** — the app shows a localized banner (“Sarvam credits are exhausted — top up on Indus, then try again”) on any `402` or on load when `/api/config` reports `creditsExhausted: true`; `429` errors are translated with the retry wait in all 11 languages. `GET /api/config` exposes `creditsExhausted` and `limits: { requestsPerMinute, heavyJobsPerHour }` for clients.

---

## Screenshots

| Home | Result with voice nudge |
|---|---|
| ![Home screen](docs/screenshots/desktop-home.png) | ![Result card](docs/screenshots/desktop-result.png) |

| Hindi UI + translated plan | Mobile result |
|---|---|
| ![Hindi UI](docs/screenshots/desktop-hindi.png) | ![Mobile result](docs/screenshots/mobile-result.png) |

**Demo script:** [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) — 90-second shot-by-shot walkthrough (plus a 60-second cutdown). Demo video link will be added here once the recording is uploaded.

---

## API

All endpoints return JSON (except static files, sample assets and SSE). Errors use `{ "error": { "status": 400, "message": "...", "hint"?: "...", "code"?: "...", "retryAfter"?: "..." } }`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Liveness, DB check, whether a Sarvam key is configured |
| `GET` | `/api/config` | Chat model, supported language codes, max input length, `creditsExhausted`, request/heavy limits |
| `GET` | `/api/samples` | The three demo inputs (bill photo, voice note, text) with asset URLs |
| `GET` | `/samples/:file` | Serves the public demo assets from `public/samples/` |
| `GET` | `/api/session` | Get (or create) the anonymous workspace; sets `kk_sid` cookie |
| `PATCH` | `/api/session` | Optional `email`, `phone`, `defaultLanguage`, `timezone` |
| `POST` | `/api/inputs` | JSON `{ "text": "...", "language"?: "..." }` or `multipart/form-data` with one `file` (image/PDF/audio) and optional `language` field → `202 { inputId, taskId, jobId }` |
| `GET` | `/api/jobs/:id` | Job status plus event log |
| `GET` | `/api/jobs/:id/events` | SSE stream of job events until the job finishes |
| `GET` | `/api/tasks` | Recent tasks in the workspace |
| `GET` | `/api/tasks/:id` | Task + steps + drafts + events + reminders + nudges + `input` (transcript / extraction) |
| `POST` | `/api/tasks/:id/translate` | `{ "targetLanguage": "hi-IN" }` → translated task view (cached) |
| `PATCH` | `/api/tasks/:id` | `{ "status": "done" \| "ready" }` or `{ "title": "..." }`; cancels/reschedules reminders |
| `GET` | `/api/tasks/:id/calendar.ics` | RFC 5545 `.ics` download with four `VALARM` reminders (ETag/304 supported) |
| `POST` | `/api/tasks/:id/nudges` | `{ "language"?: "...", "voice"?: "..." }` → `{ nudgeId, audioUrl, script, cached }` |
| `GET` | `/api/nudges/:id/audio` | Streams the generated nudge audio (`audio/wav`, private cache) |
| `POST` | `/api/tasks/:id/actions/:action` | `confirm_done` or `snooze` (`{ "minutes"?: 60 }` or `{ "until": ISO }`) |
| `GET` | `/api/reminders/stream` | SSE stream of due reminder events for the workspace |

`POST /api/inputs` limits: one file per request, 10 MB max, file kind detected from magic bytes only. Errors use the envelope: `400` missing/empty file, `413` too large, `415` unsupported type or content type, `429` rate/heavy limit (with `Retry-After`), `402` credits exhausted (fast-fail while the guard is open).

Job events include the stage sequence `captured → understood → planned → ready` (or `needs_clarification` on `ready`), optional `degraded`, and media-only `progress` events (`transcribing`, `extracting`, `planning`) with a human-readable message.

---

## Deploy

The app ships as **one container plus one persistent volume** at `/app/data` (SQLite database + uploads). See [deploy/README.md](./deploy/README.md) for the Dockerfile, env table and host notes, and [.github/workflows/ci.yml](./.github/workflows/ci.yml) for the Node 24 typecheck + test workflow.

```bash
docker build -t smaran .
docker run -d -p 3000:3000 --env-file .env -v smaran-data:/app/data smaran
```

**Live link:** [https://kal-ka-kaam.onrender.com/](https://kal-ka-kaam.onrender.com/)

---

## Project layout

```text
.
├── src/
│   ├── server.ts              # entry point
│   ├── app.ts                 # Fastify app, multipart/static files, error envelope
│   ├── config.ts              # env loading + typed config
│   ├── store.ts               # SQLite schema + additive migrations + repositories
│   ├── types.ts               # shared types
│   ├── media.ts               # magic-byte media sniffing
│   ├── http.ts                # error helpers
│   ├── limits.ts              # sliding-window rate limiter + credits circuit breaker
│   ├── sarvam/
│   │   ├── client.ts          # Sarvam 105B chat client
│   │   ├── speech.ts          # Saaras v4 speech-to-text client
│   │   ├── vision.ts          # Sarvam Vision Extract async client
│   │   ├── translate.ts       # Mayura translation client
│   │   ├── tts.ts             # Sarvam's latest TTS model client (voice nudges)
│   │   └── http.ts            # shared retry/error mapping
│   ├── agent/                 # plan schema, prompts, orchestrator, fallbacks
│   ├── execution/ics.ts       # RFC 5545 calendar generator
│   ├── nudges/script.ts       # per-language nudge templates
│   ├── reminders/             # schedule rules, scheduler, SSE hub
│   └── routes/                # session, inputs, tasks, calendar, nudges, reminders, meta, guard
├── public/
│   ├── index.html / app.js / styles.css   # single-page frontend (no framework)
│   ├── i18n.js                # 11-language UI strings (143 keys/language)
│   └── samples/               # bill.png, lic-renewal.wav demo assets
├── docs/
│   ├── DEMO_SCRIPT.md         # 90-second demo shot list
│   └── screenshots/           # README screenshots (desktop, mobile, Hindi)
├── test/                      # 102 offline tests
├── deploy/README.md           # deployment guide
├── Dockerfile / .dockerignore
├── .github/workflows/ci.yml
├── .env.example
└── package.json
```

---

## Roadmap

- [x] **Day 1 — Dec 25:** public repo, Fastify skeleton, Sarvam 105B text → structured plan, single-screen UI, tests.
- [x] **Day 2 — Dec 26:** bill photo/PDF extraction (Vision Extract), voice notes (Saaras v4), capture UI with live progress and source display, upload security, Dockerfile + CI, live Render deploy.
- [x] **Day 3 — Dec 27:** 10 Indian languages + Mayura translation, `.ics` calendar export, voice nudges via Sarvam's latest TTS model, reminder scheduler + snooze + SSE notifications.
- [x] **Day 4 — Dec 28:** 60/min + 10/hour per-session rate limits with `Retry-After`, 402 credits guard + localized banner, README screenshots, 90-second demo script, docs and tests.
- [ ] **Day 5 — Dec 29–30:** demo video upload, freeze, fixes, final submission.

---

## Hackathon

- **Event:** Sarvam Year-End Hackathon · Dec 25–30, 2026
- **Resolution:** 05 — *Stop Procrastinating*
- **Brief:** *Build an agent that gets everyday tasks done for you.*
- **Built by:** Dhruv Garg ([@dhruvgarg23](https://github.com/dhruvgarg23))
- **Social:** `#SarvamYearEndHackathon`
