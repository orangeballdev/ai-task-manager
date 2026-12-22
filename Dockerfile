# syntax=docker/dockerfile:1
#
# One image serves every service (app, worker, migrate, integrations) and every workload
# plugin. Plugins' heavier tools — FFmpeg, speech-to-text, motion graphics for the video
# plugin — aren't baked in: users download the ones they need from Settings -> Plugins, and
# the worker installs them into TOOLS_PATH on the data volume (src/worker/components.ts).
# The image only carries the shared system libraries those downloads can't bring themselves
# as a non-root user (Chromium's, plus xz to unpack FFmpeg), which is a few tens of MB.
# (There used to be a separate `media` target; it's gone.)

# package.json reduced to what `npm ci` reads. The real one also changes with every script
# edit (the `test` script lists each test file), which used to reinstall every package.
# Docker compares the copied file's content, so only a dependency change gets past this.
FROM node:20-slim AS manifest
WORKDIR /manifest
COPY package.json package-lock.json ./
RUN node -e 'const fs = require("fs"); const p = JSON.parse(fs.readFileSync("package.json", "utf8")); \
    for (const k of ["scripts", "description", "keywords"]) delete p[k]; \
    fs.writeFileSync("package.json", JSON.stringify(p, null, 2));'

FROM node:20-slim AS base

RUN apt-get update && apt-get install -y --no-install-recommends \
    git openssh-client bash curl ca-certificates ripgrep python3 python3-pip \
    make g++ gosu xz-utils \
    && rm -rf /var/lib/apt/lists/*

# Shared libraries and fonts headless Chromium needs. The browser itself is downloaded from
# Settings -> Plugins -> Video -> Motion graphics, but a non-root worker can't apt-install
# what it links against, so those live here (the same list Playwright installs for Chromium
# on Debian 12).
RUN apt-get update && apt-get install -y --no-install-recommends \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 \
    libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 \
    libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 libxshmfence1 \
    fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# Install GitHub CLI (optional — used for PR operations)
RUN ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/') && \
    GH_VER=$(curl -sf https://api.github.com/repos/cli/cli/releases/latest | grep '"tag_name"' | sed 's/.*"v\([^"]*\)".*/\1/') && \
    curl -sL "https://github.com/cli/cli/releases/download/v${GH_VER}/gh_${GH_VER}_linux_${ARCH}.tar.gz" | tar xz -C /tmp && \
    mv "/tmp/gh_${GH_VER}_linux_${ARCH}/bin/gh" /usr/local/bin/gh || true

# Install subscription-backed coding agent CLIs globally so they are available
# to the app and worker containers.
#
# claude-code is version-pinned (rather than left to float to whatever is
# latest at build time) for two reasons: it keeps the model list in
# src/lib/models.ts working — newer model IDs (e.g. claude-opus-5-5) require
# a CLI new enough to know about them, and an unpinned `npm install -g` line
# is also a stable string that Docker happily reuses from its build cache
# forever, silently keeping a stale/incompatible CLI even across rebuilds.
# When bumping ANTHROPIC_MODELS to a new model family, bump this version too
# (and the RUN line changes, which also busts the Docker cache).
RUN npm install -g @anthropic-ai/claude-code@2.1.281 @openai/codex

# Browser control for agents: the Playwright MCP server (`playwright-mcp`) plus the headless
# Chromium its bundled Playwright expects, so a task can open websites, click through them
# and record videos. It does nothing until it's added in Settings -> MCP Servers (stdio,
# command `playwright-mcp`; see docs/architecture/agent-environment.md). The browser is
# installed by the MCP package itself so the two versions always match (the full browser,
# which the MCP uses even when headless, plus Playwright's ffmpeg for video recording; not
# the separate headless shell). Pinned for the same build-cache reason as claude-code above.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npm install -g @playwright/mcp@0.0.86 && \
    playwright-mcp install-browser --no-shell --no-progress chromium && \
    chmod -R a+rX /opt/ms-playwright

# uid pinned (it was already 1001: node:20-slim's own `node` user is 1000) so the
# build cache mounts below can be owned by it. Every volume mount point exists in the
# image owned by appuser, so Docker gives a new named volume that ownership and the
# container never needs root to fix it.
RUN useradd -m -u 1001 -s /bin/bash appuser && \
    mkdir -p /data /workspaces /app \
      /home/appuser/.claude /home/appuser/.claude-task-manager /home/appuser/.codex && \
    chown appuser:appuser /data /workspaces /app \
      /home/appuser/.claude /home/appuser/.claude-task-manager /home/appuser/.codex

USER appuser
WORKDIR /app

# Without the scripts there's no postinstall (`prisma generate`) either, so the schema isn't
# needed yet and a migration doesn't reinstall anything: the build step below generates the client.
COPY --from=manifest --chown=appuser:appuser /manifest/ ./
# npm's download cache survives between builds, so a dependency change only
# fetches what's new instead of every package.
RUN --mount=type=cache,target=/home/appuser/.npm,uid=1001,gid=1001 npm ci --include=dev

COPY --chown=appuser:appuser . .
# Next.js's build cache survives between builds too (it isn't part of the image),
# so unchanged pages aren't recompiled from scratch. .next is created first as
# appuser: otherwise the mount creates it owned by root and the build can't write to it.
RUN mkdir -p .next
#
# Shown as the version in the app's help (?) modal; images.yml passes the image's
# sha- tag and the full commit. Declared here, after the dependency layers, so a
# new value only rebuilds from this point. Empty for a local `--build`.
ARG APP_VERSION=
ARG GIT_COMMIT=
#
# Prerendering some pages (e.g. /docs/api) reads Settings, so the build gets a
# throwaway database. It isn't kept: the containers use /data. `db push` creates
# the current schema in one step, and /dev/shm keeps it in memory. Replaying
# every migration on disk took about a minute per build.
RUN --mount=type=cache,target=/app/.next/cache,uid=1001,gid=1001 \
    export DATABASE_URL=file:/dev/shm/build.db && \
    npx prisma generate && npx prisma db push && npm run build && rm -f /dev/shm/build.db* && \
    npm run build:services && \
    chmod +x entrypoint.sh scripts/healthcheck.sh && \
    cp -r public .next/standalone/public && \
    cp -r .next/static .next/standalone/.next/static

EXPOSE 3000

# The worker and integrations processes are precompiled to dist/*.mjs (build:services
# above) and started with plain `node`: under `npx tsx` each one also kept npm, the tsx
# launcher and an esbuild service resident, about 200 MB more per process.
#
# The app container is healthy once /login answers on $PORT. The worker, integrations
# and migrate containers run the same image but serve nothing, so the script passes
# for them (see scripts/healthcheck.sh). start-period covers the first boot.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD ["/app/scripts/healthcheck.sh"]

# The container runs as appuser, never root. Volumes that predate the mount points above
# (or that a host creates as root) are handed to appuser by a one-shot root step outside
# the image: the `volume-perms` service in docker-compose.yml, the `volume-perms` init
# container in the Helm chart. Started as root anyway (`--user 0`), the entrypoint fixes
# ownership itself and drops to appuser.
USER appuser
ENTRYPOINT ["./entrypoint.sh"]
CMD ["node", ".next/standalone/server.js"]
