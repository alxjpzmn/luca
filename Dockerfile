# Stage 1: Build TypeScript
FROM node:24-bookworm-slim AS builder

WORKDIR /app

# Install build tools (needed for better-sqlite3 native module)
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
  && rm -rf /var/lib/apt/lists/*

# Copy package files and install ALL dependencies (including dev for tsc)
COPY package.json package-lock.json* ./
RUN npm install

# Copy source and compile TypeScript
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Stage 2: Runtime
FROM node:24-bookworm-slim

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

WORKDIR /app

# Install runtime system dependencies in a single layer
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    curl \
    iptables \
    dnsmasq-base \
    nftables \
    gosu \
    ripgrep \
    jq \
    tree \
    unzip \
    postgresql-client \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# Install headless Chromium for browser scraping
# Playwright's pre-built binaries only support x86_64, so on ARM (e.g. Raspberry Pi)
# we fall back to Debian's system Chromium package.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN ARCH=$(dpkg --print-architecture) \
  && if [ "$ARCH" = "amd64" ]; then \
       npx -y playwright install --with-deps chromium; \
     else \
       apt-get update \
       && apt-get install -y --no-install-recommends chromium fonts-liberation \
       && rm -rf /var/lib/apt/lists/* \
       && mkdir -p /opt/playwright; \
     fi

# Install Bun runtime (for workspaces that use Bun as their package manager)
RUN curl -fsSL https://bun.sh/install | bash \
  && cp /root/.bun/bin/bun /usr/local/bin/bun \
  && ln -s /usr/local/bin/bun /usr/local/bin/bunx \
  && rm -rf /root/.bun

# Install Claude Code CLI
# Native installer may reject aarch64 on ARM (https://github.com/anthropics/claude-code/issues/3569),
# so fall back to npm global install if it fails.
RUN (curl -fsSL https://claude.ai/install.sh | bash \
      && cp /root/.local/bin/claude /usr/local/bin/claude \
      && rm -rf /root/.local/bin/claude /root/.local/share/claude) \
  || npm install -g @anthropic-ai/claude-code

# Pre-install MCP servers for agent use (postgres, fetch, playwright)
# Globally installed so they're available without npx download delays
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip \
  && rm -rf /var/lib/apt/lists/* \
  && pip install --break-system-packages mcp-server-fetch \
  && npm install -g @modelcontextprotocol/server-postgres @playwright/mcp

# Copy compiled output and production dependencies from builder
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./

# Create non-root user, data dir, and git config in one layer
RUN userdel -r node 2>/dev/null; \
    groupadd -g 1000 app \
  && useradd -u 1000 -g 1000 -m -s /bin/bash app \
  && mkdir -p /app/data /home/app/.claude /home/app-agent \
  && chown -R app:app /app /home/app/.claude /home/app-agent /opt/playwright \
  && git config --system safe.directory /workspace \
  && git config --system user.name "Claude Agent" \
  && git config --system user.email "claude@agent.local"

# Claude Code headless environment
ENV DISABLE_AUTOUPDATER=1
ENV DISABLE_TELEMETRY=1

# Playwright browser config — skip downloads at runtime, use pre-installed browser
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=true

COPY entrypoint.sh /entrypoint.sh
COPY generate-dnsmasq-conf.sh /app/generate-dnsmasq-conf.sh

EXPOSE 4000

ENTRYPOINT ["/bin/bash", "/entrypoint.sh"]
CMD ["node", "dist/index.js"]
