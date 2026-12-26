# Kal Ka Kaam — Day 2 runtime image.
# One container, one persistent volume mounted at /app/data.
FROM node:24-slim

WORKDIR /app

# Production defaults. The host/platform may override PORT and any of the
# Sarvam settings at runtime; secrets are supplied as env vars, never baked in.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATABASE_PATH=/app/data/kk.db \
    UPLOAD_DIR=/app/data/uploads

# Dependencies first so Docker can cache this layer across app-code changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# App files needed at runtime. No .env, data, uploads, tests, docs or .git.
COPY tsconfig.json ./
COPY src ./src
COPY public ./public

# SQLite database and uploaded media both live under the single volume mount.
RUN mkdir -p /app/data/uploads
VOLUME ["/app/data"]

EXPOSE 3000

# Liveness via the app's own /api/health endpoint (Node's built-in fetch,
# so no curl/wget is needed in the slim image).
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT ?? '3000') + '/api/health').then(async (res) => { const body = await res.json(); if (!res.ok || body.ok !== true) process.exit(1); }).catch(() => process.exit(1))"]

CMD ["node", "src/server.ts"]
