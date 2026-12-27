FROM oven/bun:1.4.3
WORKDIR /opt/echoflow
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production && mkdir -p /state && chown bun:bun /state
COPY bunfig.toml preload.ts tsconfig.json LICENSE THIRD_PARTY_LICENSES.md ./
COPY src/ src/
COPY mobile/src/core/androidUpdateManifest.ts mobile/src/core/
COPY mobile/src/config/productIdentity.generated.ts mobile/src/config/
COPY adapters/ adapters/
RUN cd adapters && bun install --frozen-lockfile --production
COPY bin/ bin/
COPY stubs/ stubs/
COPY deploy/standalone/run.sh deploy/standalone/run.sh
ENV HOME=/state CLAUDE_CONFIG_DIR=/state/data ECHOFLOW_SKIP_DOTENV=1
USER bun
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["sh", "deploy/standalone/run.sh", "health"]
ENTRYPOINT ["sh", "deploy/standalone/run.sh"]
CMD ["start"]
