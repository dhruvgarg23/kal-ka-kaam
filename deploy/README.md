# Deploying Smaran

Smaran runs as **one container plus one persistent volume**. There is no build step: Node 24 runs TypeScript directly (`node src/server.ts`). The container needs no Sarvam key to boot — without a key, planning falls back to the built-in degraded plan — but real plans need `SARVAM_API_KEY` supplied by the host.

## What persists

Everything stateful lives under one directory, mounted at **`/app/data`**:

| Path | Contents |
|---|---|
| `/app/data/kk.db` | SQLite database (`DATABASE_PATH=/app/data/kk.db`). WAL sidecar files sit beside it. |
| `/app/data/uploads` | Uploaded media such as bill images and voice notes (`UPLOAD_DIR=/app/data/uploads`). |

Nothing else in the container needs to survive a restart. Keep the volume attached and the container replaceable.

## Quick start with Docker

```bash
# Build from the repo root (uses Dockerfile + .dockerignore)
docker build -t smaran .

# Run with the data volume, env file and a mapped port
docker run -d \
  --name smaran \
  -p 3000:3000 \
  --env-file .env \
  -v smaran-data:/app/data \
  smaran
```

Check it:

```bash
curl http://localhost:3000/api/health
# -> {"ok":true,"hasSarvamKey":...,"chatModel":"...","db":true,"time":...}
```

The image defines a `HEALTHCHECK` that polls `GET /api/health` on `127.0.0.1:${PORT:-3000}` inside the container using Node's built-in `fetch`, so `docker ps` shows `healthy` once the server is up. `GET /api/health` makes no paid upstream call.

`.env` stays on your machine (it is gitignored and excluded from the image via `.dockerignore`). Never commit it, never bake it into the image, and pass it at runtime with `--env-file` or your host's secret manager.

### Running locally over plain HTTP

The image sets `NODE_ENV=production`, and the app makes the session cookie `Secure` in production unless told otherwise. Behind HTTPS (any real host) the default is correct. For a plain `http://localhost:3000` test in a browser, set `COOKIE_SECURE=false` in `.env` (or pass `-e COOKIE_SECURE=false`) so the session cookie is accepted without TLS.

## Environment variables

| Variable | Container default | Required? | Notes |
|---|---|---|---|
| `SARVAM_API_KEY` | — | For real plans | **Secret.** Subscription key for Sarvam. Set on the host only. Without it the app boots and serves degraded fallback plans. |
| `SARVAM_BASE_URL` | `https://api.sarvam.ai` | No | Override Sarvam API base URL. |
| `SARVAM_CHAT_MODEL` | `sarvam-105b` | No | Chat model used for planning. |
| `SARVAM_REASONING_EFFORT` | `low` | No | `off`, `low`, `medium`, `high`. |
| `SARVAM_TEMPERATURE` | `0.2` | No | Lower is more consistent for structured output. |
| `SARVAM_STT_MODEL` | app default | No | Speech-to-text model for voice notes. |
| `SARVAM_VISION_MODEL` | app default | No | Vision model for bill/PDF images. |
| `SARVAM_TRANSLATE_MODEL` | app default | No | Translation model for task/UI localization. |
| `SARVAM_TTS_MODEL` | — | For voice nudges | TTS model enabled for your Sarvam account. Voice nudges return a friendly 503 until set. |
| `SARVAM_TTS_SPEAKER` | — | For voice nudges | Default voice for voice nudges. |
| `SARVAM_TTS_VOICES` | — | No | Optional JSON map of per-language voices, e.g. `{"hi-IN":"<voice-id>"}`. |
| `SARVAM_DICTATE_MODEL` | — | No | Optional Dictate model override. |
| `SARVAM_PRISM_MODEL` | `sarvam-prism` | No | Sarvam Prism model for task triage. |
| `SARVAM_DUBBING_BASE_URL` | `<SARVAM_BASE_URL>/dubbing` | No | Content Studio Dubbing API base URL. |
| `SARVAM_COWORK_BASE_URL` | `https://chat.sarvamclaw.sarvam.ai` | No | Cowork Managed Agents base URL. |
| `SARVAM_COWORK_AGENT_ID` | — | No | Optional pinned Cowork agent id. |
| `SARVAM_VOICE_AGENTS_API_KEY` | falls back to `SARVAM_API_KEY` | For calls | **Secret.** Voice Agents workspace API key. |
| `SARVAM_VOICE_AGENTS_BASE_URL` | `https://apps.sarvam.ai` | No | Voice Agents base URL. |
| `SARVAM_VOICE_AGENTS_ORG_ID` | — | For calls | Voice Agents organization id. |
| `SARVAM_VOICE_AGENTS_WORKSPACE_ID` | — | For calls | Voice Agents workspace id. |
| `SARVAM_VOICE_AGENTS_APP_ID` | — | For calls | Deployed voice agent id. |
| `SARVAM_VOICE_AGENTS_APP_VERSION` | `1` | No | Deployed voice agent version. |
| `SARVAM_VOICE_AGENTS_CONNECTION_ID` | — | For calls | Telephony connection id. |
| `SARVAM_VOICE_AGENTS_PHONE_NUMBER` | — | For calls | Agent phone number in E.164. |
| `SARVAM_VOICE_AGENTS_WEBHOOK_URL` | — | No | Public webhook URL for call outcomes. |
| `SARVAM_VOICE_AGENTS_WEBHOOK_SECRET` | — | No | Shared secret for the call webhook. |
| `NODE_ENV` | `production` | No | Keep `production` on hosts. |
| `HOST` | `0.0.0.0` | No | Must stay `0.0.0.0` inside the container so the host can reach it. |
| `PORT` | `3000` | No | Platforms often inject their own; the server and health check honour it. |
| `COOKIE_SECURE` | app: secure in production | No | Set `true` behind HTTPS; set `false` only for plain-HTTP local tests. |
| `DATABASE_PATH` | `/app/data/kk.db` | No | Keep it under `/app/data`. |
| `UPLOAD_DIR` | `/app/data/uploads` | No | Keep it under `/app/data`. |

Secrets belong in your hosting platform's environment/secret settings or a local untracked `.env` passed via `--env-file`. The image contains no `.env` and no key.

## Runtime limits and credits behaviour

Limits are in process memory per anonymous workspace/session (no extra config or storage):

- **60 API requests/minute** per session, and **10 heavy jobs/hour** per session (`POST /api/inputs`, uncached `POST /api/tasks/:id/nudges`, new `POST /api/tasks/:id/dubs`, `POST /api/tasks/:id/calls`). Over-limit calls get `429` with `Retry-After` and `code: "rate_limited"` or `"heavy_limit"`.
- **Credits circuit breaker** — any upstream Sarvam `402` opens a 5-minute guard; new heavy/translation calls fail fast with `402`, `code: "credits_exhausted"` and `Retry-After` instead of repeating paid calls, and the UI shows a localized banner. Cached nudges and translations still serve.
- Limits and the credits guard reset when the container restarts, and are shared across sessions running in the same single container instance. Run one replica per container unless you add an external limiter.

## Volume and backups

Mount a persistent volume (or a host directory you own and that is writable by the container process) at **`/app/data`**. The container runs as the image's default user, so a fresh named volume works without any extra ownership setup.

- **Named volume** (local Docker): `-v smaran-data:/app/data`.
- **Host bind mount** (local Docker): `-v "$PWD/smaran-data:/app/data"` — make sure the directory is writable by the container.
- **Hosted platform**: attach a persistent volume/disk at `/app/data` and keep it across deploys. On hosts that mount an empty volume over `/app/data`, both the database file's parent directory and `UPLOAD_DIR` are created on demand if they are missing — keep `/app/data` writable.

**Backup:** stop the container (or accept a consistent snapshot) and copy the whole `/app/data` directory — the SQLite file with its `-wal`/`-shm` sidecars plus `uploads/`. **Restore:** mount a volume containing that copied directory at `/app/data` and start the container. Back up the volume, not the container.

## Deploying on container hosts (Railway, Render, Fly.io-style)

1. Point the host at this repository; it builds from the root `Dockerfile` with no build command or start command override.
2. Attach a persistent volume/disk mounted at `/app/data`. This single mount covers both the SQLite database and uploaded media.
3. Set environment variables in the host dashboard or CLI: at minimum `SARVAM_API_KEY` (secret) and `COOKIE_SECURE=true` when served over HTTPS. Leave `HOST=0.0.0.0`; let the platform set `PORT` if it wants (the app and health check read it). Optionally set `SARVAM_BASE_URL`, `SARVAM_CHAT_MODEL`, `SARVAM_REASONING_EFFORT`, `SARVAM_TEMPERATURE`, `SARVAM_STT_MODEL`, `SARVAM_VISION_MODEL`, `SARVAM_TRANSLATE_MODEL`, and for voice nudges `SARVAM_TTS_MODEL` + `SARVAM_TTS_SPEAKER` (or `SARVAM_TTS_VOICES`).
4. Set the health check path to `GET /api/health` (port `3000` or `$PORT`). It returns `200` JSON with no paid upstream call.
5. Deploy or restart. Never commit `.env`; use the platform's secret store.

## CI (GitHub Actions)

`.github/workflows/ci.yml` runs on every push to `main`, every pull request to `main`, and manual dispatch:

- `ubuntu-latest`, Node.js `24` (matching the runtime), npm cache.
- `npm ci` → `npm run typecheck` → `npm test`.
- Tests are offline and use in-memory SQLite and fake Sarvam clients, so **no Sarvam key or other secrets** are configured in CI.
- Workflow permissions are read-only (`contents: read`) and superseded runs on the same ref are cancelled.

To run the same checks locally:

```bash
npm ci
npm run typecheck
npm test
```
