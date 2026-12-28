# Smaran

**Tomorrow's work, done today.** Smaran is a multilingual agent that turns everyday chores into done work: tell it what you've been putting off — type it, upload a bill photo/PDF or record a voice note — and it understands the messy input, plans the next step and drafts the boring reply in your language.

Built solo for the **Sarvam Year-End Hackathon 2026** — **Resolution 05 · Stop Procrastinating**: *“Build an agent that gets everyday tasks done for you.”* (Dec 25–30, 2026).

**Live demo:** [https://kal-ka-kaam.onrender.com/](https://kal-ka-kaam.onrender.com/)

> **Status:** text, bill photo/PDF and voice-note inputs run end-to-end on Sarvam 105B, Document AI (Vision Extract), Dictate (with Saaras v4 fallback), Mayura Translate, Sarvam Prism, Sarvam's latest TTS model, Content Studio voice dubbing, Cowork and Sarvam Voice Agents outbound calls — with `.ics` calendar export, reminder scheduling, snooze, voice nudges, dubbed nudges, follow-through chat, phone reminder calls, full UI localization across English + 10 Indian languages, per-session rate limits, a credits-exhausted circuit breaker and banner, a live Docker deploy on Render and GitHub Actions CI.

---

## What works today

- Chat-style responsive web app at `/` — a sidebar of earlier tasks, a conversation thread with user and Smaran messages, and a bottom composer for text, photo/PDF and voice. No signup, no framework, no build step.
- Anonymous workspace scoped by an `httpOnly` cookie; optional contact fields.
- **Type** a chore (up to 4,000 characters) in English, Hinglish, Hindi or other Indian scripts.
- **Photo / PDF** upload (PNG, JPEG, TIFF, PDF; up to 10 MB) — Sarvam **Vision Extract** (`sarvam-vision-v1`) reads the vendor, amount, due date, reference number and action required, then shows what it read with per-field confidence.
- **Voice note** — record up to 30 seconds in the browser or upload audio (WAV, MP3, M4A, OGG/WebM, FLAC; up to 10 MB) — **Sarvam Dictate** (`POST /v2/dictate`, `mode=codemix`) transcribes and cleans up the note and auto-detects the language; if Dictate is unavailable or returns no speech, the app falls back to **Saaras v4** (`saaras:v4`). The transcript is shown alongside the plan, and the crew slip records which transcriber was used.
- Three one-click demo inputs: an electricity bill photo, a LIC renewal voice note and a landlord message in Hinglish.
- **Sarvam 105B** turns the input (text, transcript or extracted document fields) into a structured plan: title, category, language, deadline, amount, vendor, steps and optional ready-to-use drafts.
- **Sarvam Prism read** — after planning, Sarvam Prism's Decisions API scores the task with calibrated confidence for urgency (`now` / `today` / `this_week` / `later`), whether it is a quick win, and how likely you are to keep putting it off. The task card shows a localized triage strip (priority, quick-win, put-off risk) and the crew slip credits Prism. If Prism fails, planning still finishes without a triage strip.
- Live progress: the UI streams stage changes plus "Listening to your voice note…" / "Reading your document…" updates as the job runs, then renders the task card with steps, copyable drafts and mark done / undo.
- **Calendar export** — download an RFC 5545 `.ics` file with the deadline and four `VALARM` reminders (T-7d, T-1d, T-2h, T-0) from the task card.
- **Voice nudge** — generate a short spoken reminder in the task/UI language using Sarvam's latest TTS model, play it inline and download the audio. Generated audio is cached by content hash so repeats don't re-bill.
- **Dub the nudge with Content Studio** — once a voice nudge exists, pick another Indian language and dub it through Sarvam's Content Studio Dubbing API: the app uploads the nudge audio, starts the job, shows live progress while polling, then plays and offers the dubbed audio for download. Completed dubs are cached per nudge + target language, and failed jobs can be retried.
- **Ask Cowork** — on planned tasks, ask the deployed Cowork agent for one tiny next step or a ready-to-send line. The app creates, versions and deploys a `smaran-follow-through` Managed Agent once (or uses a pinned `SARVAM_COWORK_AGENT_ID`), keeps one Cowork conversation per task, stores the chat, and replies in the language you wrote in.
- **Call me with Sarvam Voice Agents** — on planned tasks, enter a phone number and tap **Call me**. The app places an instant outbound call through Sarvam Voice Agents (Samvaad) with the task title, starter step and draft as agent variables, stores a masked call history, and accepts an optional webhook for call outcome and transcript. Calling is shown as unavailable until the Voice Agents workspace settings are configured.
- **Reminders & snooze** — deadline reminders are scheduled automatically (quiet hours 22:00–07:00 IST respected), the task card shows the next reminder, snooze (1 hour / till tomorrow) reschedules it, and due reminders arrive over SSE as an in-app toast (plus a system notification when permitted).
- **Full UI localization** — English + 10 Indian languages (`hi-IN`, `bn-IN`, `ta-IN`, `te-IN`, `gu-IN`, `kn-IN`, `ml-IN`, `mr-IN`, `pa-IN`, `od-IN`), including task translation via Mayura and all new triage, dubbing, calling and Cowork controls (198 UI keys per language).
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
| `npm test` | 144 tests with `node --test` (offline, in-memory SQLite, fake Sarvam clients) |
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
| `SARVAM_STT_MODEL` | `saaras:v4` | Sarvam speech-to-text fallback model. |
| `SARVAM_DICTATE_MODEL` | — | Optional Dictate model override (omitted for the default). |
| `SARVAM_VISION_MODEL` | `sarvam-vision-v1` | Sarvam Document AI (Vision Extract) model. |
| `SARVAM_TRANSLATE_MODEL` | `mayura:v1` | Sarvam Mayura translation model. |
| `SARVAM_PRISM_MODEL` | `sarvam-prism` | Sarvam Prism model used for task triage. |
| `SARVAM_TTS_MODEL` | — | TTS model enabled for your Sarvam account (required for voice nudges and nudge dubbing). |
| `SARVAM_TTS_SPEAKER` | — | Default voice for voice nudges. |
| `SARVAM_TTS_VOICES` | — | Optional JSON map of per-language voices, e.g. `{"hi-IN":"<voice-id>"}`. |
| `SARVAM_DUBBING_BASE_URL` | `https://api.sarvam.ai/dubbing` | Base URL for Content Studio Dubbing API. |
| `SARVAM_COWORK_BASE_URL` | `https://chat.sarvamclaw.sarvam.ai` | Base URL for Cowork Managed Agents. |
| `SARVAM_COWORK_AGENT_ID` | — | Optional pinned Cowork agent id; otherwise the app creates and persists its own deployed agent. |
| `SARVAM_VOICE_AGENTS_API_KEY` | falls back to `SARVAM_API_KEY` | Workspace API key from Voice Agents → Settings → API Key. |
| `SARVAM_VOICE_AGENTS_BASE_URL` | `https://apps.sarvam.ai` | Base URL for Voice Agents instant outbound calls. |
| `SARVAM_VOICE_AGENTS_ORG_ID` | — | Organization id from the Voice Agents dashboard URL or Settings. |
| `SARVAM_VOICE_AGENTS_WORKSPACE_ID` | — | Workspace id from the Voice Agents dashboard URL or Settings. |
| `SARVAM_VOICE_AGENTS_APP_ID` | — | Deployed voice agent id used for reminder calls. |
| `SARVAM_VOICE_AGENTS_APP_VERSION` | `1` | Committed/deployed version of that voice agent. |
| `SARVAM_VOICE_AGENTS_CONNECTION_ID` | — | Telephony connection id (Exotel, Twilio, rented number, etc.). |
| `SARVAM_VOICE_AGENTS_PHONE_NUMBER` | — | Agent phone number in E.164 used to place the call. |
| `SARVAM_VOICE_AGENTS_WEBHOOK_URL` | — | Optional public URL for call outcome webhooks (`/api/webhooks/sarvam-voice`). |
| `SARVAM_VOICE_AGENTS_WEBHOOK_SECRET` | — | Optional shared secret; appended as `?token=` and required on webhook calls. |
| `SARVAM_REASONING_EFFORT` | `low` | `off`, `low`, `medium`, `high`. |
| `SARVAM_TEMPERATURE` | `0.2` | Lower is more consistent for structured output. |

---

## Sarvam usage

| Sarvam product | Where it is used | Model / API |
|---|---|---|
| **Token Factory** | Planning: turns messy chores into structured steps and drafts | Sarvam 105B via `POST /v2/chat/completions` |
| **Document AI** | Reads bill photos and PDFs into typed fields with confidence | Vision Extract via `POST /doc-ai/v1/job/extract` |
| **Dictate** | Primary voice-note transcription, cleanup and language detection | `POST /v2/dictate` (`mode=codemix`) |
| **Saaras** | Voice-note fallback transcriber if Dictate fails or returns empty | `saaras:v4` via `POST /speech-to-text` |
| **Mayura** | Translates plans, steps, drafts and questions across 11 languages | `mayura:v1` via `POST /translate` |
| **Sarvam Prism** | Calibrated task triage after planning | Decisions API `POST /v2/systemone` (`sarvam-prism`) |
| **Sarvam's latest TTS model** | Speaks short reminders as voice nudges | `POST /text-to-speech`, model/voice from env |
| **Content Studio** | Dubs a voice nudge into another Indian language | Dubbing API `/dubbing/jobs` (create, upload, start, live-status, export, download) |
| **Cowork** | Follow-through coaching chat on planned tasks | Managed Agents (`/v2/agents`, `/v1/conversations`, `/v1/responses`) |
| **Voice Agents (Samvaad)** | Places an outbound reminder call to the user's phone | Instant Outbound API `POST /api/outbounds/v1/orgs/{org_id}/workspaces/{workspace_id}/outbounds` |

- **Sarvam 105B** (`POST /v2/chat/completions`, strict JSON-schema response format) produces the structured task plan from text, a voice transcript or extracted document fields. The adapter validates output, repairs invalid JSON once, retries transient 429/5xx errors and fails fast with actionable hints on auth/credit errors.
- **Sarvam Vision Extract / Document AI** (`sarvam-vision-v1`, `POST /doc-ai/v1/job/extract`) runs an async extraction job on bill photos and PDFs with a typed schema (`document_type`, `vendor`, `amount_rupees`, `due_date`, `reference_number`, `action_required`, `summary`), polls job status, then reads normalized fields and per-field confidence from the results.
- **Sarvam Dictate** (`POST /v2/dictate`, multipart `file` + `mode=codemix`, `language_code` omitted for auto-detection) transcribes voice notes up to 30 seconds using the finished `text` and raw `transcript`, maps provider Odia `or-IN` to the app's `od-IN`, and records a `transcription` event (`provider: "dictate"`). If Dictate fails or returns no speech, **Saaras v4** (`saaras:v4`, `POST /speech-to-text`, `mode=transcribe`, `language_code=unknown`) is used as fallback. Longer audio is not chunked; the UI limits recordings to 30 seconds.
- **Mayura** (`mayura:v1`, `POST /translate`, `mode=modern-colloquial`) translates generated plans, steps, drafts and clarifying questions across English + 10 Indian languages (`hi-IN`, `bn-IN`, `ta-IN`, `te-IN`, `gu-IN`, `kn-IN`, `ml-IN`, `mr-IN`, `pa-IN`, `od-IN`).
- **Sarvam Prism** (`POST /v2/systemone`, model `sarvam-prism` by default) receives the task state and three typed questions — a `choice` for priority (`now` / `today` / `this_week` / `later`), a `noul` for quick win, and a `score` for put-off risk — and returns calibrated probabilities/confidence that are stored as `task.triage` with a `triage` event. Prism failures never block planning.
- **Sarvam's latest TTS model** (`POST /text-to-speech`) turns short per-language nudge templates into spoken reminders. The model and voice are configured through `SARVAM_TTS_MODEL` / `SARVAM_TTS_SPEAKER` (or `SARVAM_TTS_VOICES`) and are never hardcoded; audio is cached by content hash and streamed from `/api/nudges/:id/audio`.
- **Content Studio Dubbing** (`/dubbing/jobs`): create a job with source/target language and `export_options: ["audio"]` + `voice_cloning`, `PUT` the nudge WAV directly to the returned signed upload URL (no API key sent to storage), `POST /jobs/{id}/start`, poll `GET /jobs/{id}/live-status`, then read `GET /jobs/{id}/export-status?limit=20` and download the finished audio. Odia is mapped `od-IN` ↔ `or-IN`. Dubs require TTS for the source nudge and are cached per nudge + target language.
- **Cowork Managed Agents** (`https://chat.sarvamclaw.sarvam.ai`, `Authorization: Bearer` + `X-Panja-Origin: managed_agents`): the app creates a `smaran-follow-through` agent, adds a version and deploys it once (id persisted in `app_state`, or pinned via `SARVAM_COWORK_AGENT_ID`), opens one conversation per task, sends the user message through `POST /v1/responses`, polls the response status, and extracts only assistant `text` parts (ignoring reasoning) into the stored chat.
- **Sarvam Voice Agents (Samvaad)** (`https://apps.sarvam.ai`, `X-API-Key` workspace key): `POST /api/outbounds/v1/orgs/{org_id}/workspaces/{workspace_id}/outbounds` places an instant outbound call with `app_config` (`app_id`, `app_version`, `connection_config`, `agent_variables`, `app_overrides` for the task-specific opening line and language) and `user_config.user_phone_number`. The app stores only a masked phone number, consumes heavy-job quota, and optionally passes `webhook_config` so `POST /api/webhooks/sarvam-voice` can update call status, duration and transcript. Phone numbers are normalized to E.164 (10-digit Indian numbers get `+91`).

All Sarvam calls use the `api-subscription-key` header (or `Authorization: Bearer` for Cowork, `X-API-Key` for Voice Agents) from server-side env only. Upstream errors are mapped into the app's error envelope; `402` out-of-credits fails fast with a clear hint. `GET /api/config` reports which products are configured under `products: { dictate, prism, dubbing, cowork, calls }` so the UI degrades cleanly when a feature is unavailable.

---

## Limits & credits resilience

Limits are enforced in memory per anonymous workspace/session (the `kk_sid` cookie), so one noisy visitor cannot burn the shared Sarvam quota for everyone.

| Bucket | Limit | Applies to |
|---|---|---|
| General API requests | **60 / minute** per session | Every `/api/*` request that resolves a workspace |
| Heavy jobs | **10 / hour** per session | `POST /api/inputs` (new text/photo/PDF/voice plan), uncached `POST /api/tasks/:id/nudges`, new `POST /api/tasks/:id/dubs` jobs, and `POST /api/tasks/:id/calls` |

- **429 Too Many Requests** includes a `Retry-After` header (seconds) and the envelope `{ "error": { "status": 429, "code": "rate_limited" | "heavy_limit", "retryAfter": "60", "message": "...", "hint": "..." } }`. Cache hits (repeated nudges, translated views, cached dubs) and read endpoints do not consume heavy quota.
- **402 Credits guard** — when any Sarvam call (planning, transcription, extraction, translation, Prism, TTS, dubbing, Cowork, Voice Agents) returns `402`, the app opens a 5-minute circuit breaker. New heavy/translation/dub/Cowork/call requests then fail fast with `402`, `code: "credits_exhausted"`, `Retry-After`, message `Sarvam credits are exhausted.` and hint `Top up your Sarvam credits on Indus, then try again.` without calling Sarvam again. Cached nudges/translations/dubs still serve.
- **UI** — the app shows a localized banner (“Sarvam credits are exhausted — top up on Indus, then try again”) on any `402` or on load when `/api/config` reports `creditsExhausted: true`; `429` errors are translated with the retry wait in all 11 languages. `GET /api/config` exposes `creditsExhausted` and `limits: { requestsPerMinute, heavyJobsPerHour }` for clients.

---

## Screenshots

| Home | Result with voice nudge |
|---|---|
| ![Chat home](docs/screenshots/desktop-home.png) | ![Task in chat thread](docs/screenshots/desktop-result.png) |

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
| `GET` | `/api/config` | Chat model, supported language codes, max input length, `products: { dictate, prism, dubbing, cowork, calls }`, `creditsExhausted`, request/heavy limits |
| `GET` | `/api/samples` | The three demo inputs (bill photo, voice note, text) with asset URLs |
| `GET` | `/samples/:file` | Serves the public demo assets from `public/samples/` |
| `GET` | `/api/session` | Get (or create) the anonymous workspace; sets `kk_sid` cookie |
| `PATCH` | `/api/session` | Optional `email`, `phone`, `defaultLanguage`, `timezone` |
| `POST` | `/api/inputs` | JSON `{ "text": "...", "language"?: "..." }` or `multipart/form-data` with one `file` (image/PDF/audio) and optional `language` field → `202 { inputId, taskId, jobId }` |
| `GET` | `/api/jobs/:id` | Job status plus event log |
| `GET` | `/api/jobs/:id/events` | SSE stream of job events until the job finishes |
| `GET` | `/api/tasks` | Recent tasks in the workspace |
| `GET` | `/api/tasks/:id` | Task (with `triage`) + steps + drafts + events + reminders + nudges + dubs + calls + `coworkMessages` + `input` (transcript / extraction) |
| `POST` | `/api/tasks/:id/translate` | `{ "targetLanguage": "hi-IN" }` → translated task view (cached) |
| `PATCH` | `/api/tasks/:id` | `{ "status": "done" \| "ready" }` or `{ "title": "..." }`; cancels/reschedules reminders |
| `GET` | `/api/tasks/:id/calendar.ics` | RFC 5545 `.ics` download with four `VALARM` reminders (ETag/304 supported) |
| `POST` | `/api/tasks/:id/nudges` | `{ "language"?: "...", "voice"?: "..." }` → `{ nudgeId, audioUrl, script, cached }` |
| `GET` | `/api/nudges/:id/audio` | Streams the generated nudge audio (`audio/wav`, private cache) |
| `POST` | `/api/tasks/:id/dubs` | `{ "targetLanguage": "hi-IN", "sourceLanguage"?: "..." }` → creates/reuses a Content Studio dub of the latest nudge (`201` new, `200` cached); `503` if dubbing/TTS is not configured |
| `GET` | `/api/dubs/:id` | Polls live status + export list for a processing dub; returns `{ dubId, status, progress, stepLabel, audioUrl, error, ... }` |
| `GET` | `/api/dubs/:id/audio` | Streams the completed dubbed audio (`inline`, `smaran-dub-<lang>.<ext>`, private cache) |
| `GET` | `/api/tasks/:id/cowork` | Lists the task's Cowork chat messages and session |
| `POST` | `/api/tasks/:id/cowork` | `{ "message": "..." }` (1–1000 chars) → sends to the Cowork agent and returns `{ messages }`; `503` if Cowork is not configured |
| `POST` | `/api/tasks/:id/calls` | `{ "phoneNumber": "+91 98765 43210" }` → places an instant outbound call with Sarvam Voice Agents and returns `{ call, calls }`; `400` invalid phone, `503` if Voice Agents is not configured |
| `POST` | `/api/webhooks/sarvam-voice` | Optional Voice Agents webhook (`?token=<secret>` when configured) → updates call status, duration, failure reason and transcript by `attempt_id` |
| `POST` | `/api/tasks/:id/actions/:action` | `confirm_done` or `snooze` (`{ "minutes"?: 60 }` or `{ "until": ISO }`) |
| `GET` | `/api/reminders/stream` | SSE stream of due reminder events for the workspace |

`POST /api/inputs` limits: one file per request, 10 MB max, file kind detected from magic bytes only. Errors use the envelope: `400` missing/empty file, `413` too large, `415` unsupported type or content type, `429` rate/heavy limit (with `Retry-After`), `402` credits exhausted (fast-fail while the guard is open).

Job events include the stage sequence `captured → understood → planned → ready` (or `needs_clarification` on `ready`), optional `degraded`, an optional `transcription` event when Dictate was used (`{ provider: "dictate", language }`), an optional `triage` event after Prism scores the task (`{ priority, quickWin, putoffRisk }`), and media-only `progress` events (`transcribing`, `extracting`, `planning`) with a human-readable message.

Dubs, Cowork and calls share the same error envelope. `POST /api/tasks/:id/dubs` returns `400` for invalid or identical source/target languages, maps upstream Sarvam errors from the job flow, and returns `429`/`402` from the heavy-job and credits guards. `POST /api/tasks/:id/cowork` returns `400` for validation errors and maps Sarvam auth/credit errors; both endpoints return `404` for tasks outside the current workspace. `POST /api/tasks/:id/calls` returns `400` for invalid phone numbers, `503` when Voice Agents settings are missing, `429`/`402` from the heavy-job and credits guards, and maps Sarvam auth/credit errors; the webhook returns `401` for a wrong token and `200 { ok: true, updated: false }` for unknown attempts.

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
│   │   ├── speech.ts          # Saaras v4 speech-to-text fallback client
│   │   ├── dictate.ts         # Sarvam Dictate primary voice transcription client
│   │   ├── vision.ts          # Sarvam Vision Extract async client
│   │   ├── translate.ts       # Mayura translation client
│   │   ├── prism.ts           # Sarvam Prism Decisions API triage client
│   │   ├── tts.ts             # Sarvam's latest TTS model client (voice nudges)
│   │   ├── dubbing.ts         # Content Studio Dubbing API client
│   │   ├── cowork.ts          # Cowork Managed Agents client
│   │   ├── voiceAgents.ts     # Sarvam Voice Agents instant outbound call client
│   │   └── http.ts            # shared retry/error mapping
│   ├── agent/                 # plan schema, prompts, orchestrator, fallbacks
│   ├── execution/ics.ts       # RFC 5545 calendar generator
│   ├── nudges/                # nudge templates + shared prepare/synthesize service
│   ├── reminders/             # schedule rules, scheduler, SSE hub
│   └── routes/                # session, inputs, tasks, calendar, nudges, dubs, cowork, calls, reminders, meta, guard
├── public/
│   ├── index.html / app.js / styles.css   # single-page frontend (no framework)
│   ├── i18n.js                # 11-language UI strings (198 keys/language)
│   └── samples/               # bill.png, lic-renewal.wav demo assets
├── docs/
│   ├── DEMO_SCRIPT.md         # 90-second demo shot list
│   └── screenshots/           # README screenshots (desktop, mobile, Hindi)
├── test/                      # 144 offline tests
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
- [x] **Day 4 — Dec 28:** Sarvam Prism triage strip, Dictate voice transcription (Saaras fallback), Content Studio dub-nudge flow, Cowork follow-through chat, chat-style workspace UI (sidebar, conversation thread, bottom composer), 60/min + 10/hour per-session rate limits with `Retry-After`, 402 credits guard + localized banner, README screenshots, 90-second demo script, docs and tests.
- [x] **Day 5 — Dec 29:** Sarvam Voice Agents (Samvaad) instant outbound reminder calls with masked call history, optional outcome webhook + transcript, localized call panel, heavy-job quota and tests.
- [ ] **Day 5–6 — Dec 29–30:** demo video upload, freeze, fixes, final submission.

---

## Hackathon

- **Event:** Sarvam Year-End Hackathon · Dec 25–30, 2026
- **Resolution:** 05 — *Stop Procrastinating*
- **Brief:** *Build an agent that gets everyday tasks done for you.*
- **Built by:** Dhruv Garg ([@dhruvgarg23](https://github.com/dhruvgarg23))
- **Social:** `#SarvamYearEndHackathon`
