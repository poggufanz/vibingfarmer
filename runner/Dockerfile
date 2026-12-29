# runner/Dockerfile — non-custodial shadow runner (no signing keys, no on-chain submits).
# node:24-slim provides built-in node:sqlite and fetch with zero native addons.
# Shared pure-ESM strategy modules are copied from frontend/src/strategy so the
# runner uses the exact same compiler, kernel, exit rules, and invariant checker as Arena.
FROM node:24-slim
WORKDIR /app/runner
COPY --chown=node:node runner/package.json runner/package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; fi && chown -R node:node /app/runner
COPY --chown=node:node runner/src ./src
COPY --chown=node:node frontend/package.json /app/frontend/package.json
COPY --chown=node:node frontend/src/strategy/playbookCompiler.js /app/frontend/src/strategy/playbookCompiler.js
COPY --chown=node:node frontend/src/strategy/playbookDefaults.js /app/frontend/src/strategy/playbookDefaults.js
COPY --chown=node:node frontend/src/strategy/arena.js /app/frontend/src/strategy/arena.js
COPY --chown=node:node frontend/src/strategy/arenaCases.js /app/frontend/src/strategy/arenaCases.js
COPY --chown=node:node frontend/src/strategy/arenaInvariants.js /app/frontend/src/strategy/arenaInvariants.js
COPY --chown=node:node frontend/src/strategy/newsSignal.js /app/frontend/src/strategy/newsSignal.js
COPY --chown=node:node frontend/src/strategy/sha256.js /app/frontend/src/strategy/sha256.js
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "src/main.mjs"]
