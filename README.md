# Kal Ka Kaam

**Tomorrow's work, done today.** Kal Ka Kaam is a multilingual agent that turns everyday chores into done work: tell it what you've been putting off, and it understands the messy input, plans the next step and drafts the boring reply in your language.

Built solo for the **Sarvam Year-End Hackathon 2026 · Track 5 — Stop Procrastinating** (Dec 25–30, 2026).

> **Status — Day 1 of 5:** working text-in → plan-out flow on Sarvam 105B with a single-screen web UI. Image/PDF and voice input, calendar reminders, voice nudges, live deployment and more languages are planned for Days 2–4.

---

## What works today

- Single-screen web app at `/` — no signup, no framework, no build step.
- Anonymous workspace scoped by an `httpOnly` cookie; optional contact fields.
- Text input (up to 4,000 characters) in English, Hinglish, Hindi or other Indian scripts.
- Three one-click demo inputs: electricity bill, LIC renewal, landlord message.
- **Sarvam 105B** turns the raw text into a structured plan: title, category, language, deadline, amount, vendor, steps and optional ready-to-use drafts.
- Live progress in the UI, a task card with steps and copyable drafts, and mark done / undo.
- Graceful degraded mode: if Sarvam is unavailable or returns unusable output, a fallback plan is shown and clearly marked.
- SQLite persistence via Node's built-in `node:sqlite` at `data/kk.db` (gitignored).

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
| `npm test` | 31 tests with `node --test` (no network, in-memory SQLite) |
| `npm run typecheck` | `tsc --noEmit` |

Without `SARVAM_API_KEY`, every task still produces a plan from the deterministic fallback and is marked degraded.

### Configuration

Environment variables are loaded from `.env` in the repo root (existing environment variables win).

| Variable | Default | Notes |
|---|---|---|
| `SARVAM_API_KEY` | — | Required for real planning. Never committed. |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Server bind address. |
| `NODE_ENV` | `development` | `production` enables secure cookies unless overridden. |
| `COOKIE_SECURE` | `false` | Set `true` behind HTTPS. |
| `DATABASE_PATH` | `data/kk.db` | SQLite file; created automatically. |
| `SARVAM_CHAT_MODEL` | `sarvam-105b` | Sarvam chat model. |
| `SARVAM_REASONING_EFFORT` | `low` | `off`, `low`, `medium`, `high`. |
| `SARVAM_TEMPERATURE` | `0.2` | Lower is more consistent for structured output. |

---

## Sarvam usage

Day 1 uses **Sarvam 105B** via `POST https://api.sarvam.ai/v2/chat/completions` with a strict JSON schema response format and the API key in the `api-subscription-key` header.

The adapter validates the model output, retries transient rate limits/server errors, and fails fast with actionable hints on auth/credit errors. Invalid output is given one repair attempt before falling back.

The full product will add more Sarvam products for bills/PDFs, voice notes, voice reminders and Indian-language support.

---

## API

All endpoints return JSON. Errors use `{ "error": { "status": 400, "message": "...", "hint"?: "..." } }`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | Liveness, DB check, whether a Sarvam key is configured |
| `GET` | `/api/config` | Chat model, supported language codes, max input length |
| `GET` | `/api/samples` | The three demo inputs |
| `GET` | `/api/session` | Get (or create) the anonymous workspace; sets `kk_sid` cookie |
| `PATCH` | `/api/session` | Optional `email`, `phone`, `defaultLanguage`, `timezone` |
| `POST` | `/api/inputs` | `{ "text": "..." }` → `202 { inputId, taskId, jobId }`; starts a plan job |
| `GET` | `/api/jobs/:id` | Job status plus event log |
| `GET` | `/api/jobs/:id/events` | SSE stream of job events until the job finishes |
| `GET` | `/api/tasks` | Recent tasks in the workspace |
| `GET` | `/api/tasks/:id` | Task + steps + drafts + event history |
| `PATCH` | `/api/tasks/:id` | `{ "status": "done" \| "ready" }` or `{ "title": "..." }` |

`POST /api/inputs` currently accepts `application/json` text only; other input types return `415` with a hint.

---

## Project layout

```text
.
├── src/
│   ├── server.ts              # entry point
│   ├── app.ts                 # Fastify app, static files, error envelope
│   ├── config.ts              # env loading + typed config
│   ├── store.ts               # SQLite schema + repositories
│   ├── types.ts               # shared types
│   ├── http.ts                # error helpers
│   ├── sarvam/client.ts       # Sarvam chat client
│   ├── agent/                 # plan schema, prompts, orchestrator, fallback
│   └── routes/                # session, inputs, tasks, meta
├── public/                    # single-page frontend (no framework)
├── test/                      # 31 tests
├── .env.example
└── package.json
```

---

## Roadmap

- [x] **Day 1 — Dec 25:** public repo, Fastify skeleton, Sarvam 105B text → structured plan, single-screen UI, tests.
- [ ] **Day 2 — Dec 26:** bill photos and PDFs, voice notes, live deployment.
- [ ] **Day 3 — Dec 27:** calendar files, voice reminders, more languages.
- [ ] **Day 4 — Dec 28:** polish, demo video, optional voice-call reminder.
- [ ] **Day 5 — Dec 29–30:** freeze, fixes, final submission.

**Live link:** coming on Days 2–3.

---

## Hackathon

- **Event:** Sarvam Year-End Hackathon · Dec 25–30, 2026
- **Track:** 5 — *Stop Procrastinating*
- **Built by:** Dhruv Garg ([@dhruvgarg23](https://github.com/dhruvgarg23))
- **Social:** `#SarvamYearEndHackathon`
