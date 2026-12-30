FROM node:24.24.0-bookworm-slim AS application
WORKDIR /application
COPY package.json package-lock.json ./
COPY artifacts/ ./artifacts/
RUN npm ci --ignore-scripts
COPY . .
RUN node client-unit.mjs install
RUN npm run build
RUN mkdir -p .context/captured-messages .context/catalogue-builds && chown -R node:node .context && chmod 700 .context .context/captured-messages .context/catalogue-builds
USER node
EXPOSE 4319
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["node", "-e", "const { env } = require('node:process'); const role = (env.OPENLUP_ROLE || 'all').trim(); if (role === 'worker' || role === 'install') process.exit(0); const port = (env.PORT?.trim() || '4319'); fetch(`http://127.0.0.1:${port}/healthz`).then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1));"]
CMD ["node", "--experimental-strip-types", "host/entrypoint.ts"]
