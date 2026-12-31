FROM oven/bun:1.4.3 AS base
WORKDIR /opt/echoflow
COPY package.json bun.lock ./
COPY patches/react-reconciler-types-0.33.1.patch patches/gaxios-types-7.1.4.patch patches/
RUN bun install --frozen-lockfile --production && mkdir -p /state && chown bun:bun /state

FROM base AS web-dependencies
COPY desktop/package.json desktop/bun.lock desktop/
RUN cd desktop && bun install --frozen-lockfile --ignore-scripts

FROM node:22-bookworm-slim AS workspace
WORKDIR /opt/echoflow
COPY --from=web-dependencies /opt/echoflow/ ./
COPY src/ src/
COPY desktop/index.html desktop/vite.config.ts desktop/tsconfig.json desktop/
COPY desktop/scripts/vite-pdfjs-assets.ts desktop/scripts/
COPY desktop/electron/ipc/channels.ts desktop/electron/ipc/capabilities.ts desktop/electron/ipc/
COPY desktop/public/ desktop/public/
COPY desktop/src/ desktop/src/
RUN cd desktop && node ./node_modules/vite/bin/vite.js build

FROM base AS runtime
COPY bunfig.toml preload.ts tsconfig.json LICENSE THIRD_PARTY_LICENSES.md ./
COPY src/ src/
COPY harness/src/nodeFloor.js harness/src/
COPY mobile/src/core/androidUpdateManifest.ts mobile/src/core/
COPY mobile/src/config/productIdentity.generated.ts mobile/src/config/
COPY adapters/ adapters/
RUN cd adapters && bun install --frozen-lockfile --production
COPY bin/ bin/
COPY stubs/ stubs/
COPY deploy/standalone/run.sh deploy/standalone/run.sh
COPY --from=workspace /opt/echoflow/desktop/dist/ desktop/dist/
ENV HOME=/state CLAUDE_CONFIG_DIR=/state/data ECHOFLOW_SKIP_DOTENV=1
USER bun
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["sh", "deploy/standalone/run.sh", "health"]
ENTRYPOINT ["sh", "deploy/standalone/run.sh"]
CMD ["start"]
