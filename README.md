# LUCA — Autonomous Claude Code Orchestrator

A sequential task orchestrator that runs Claude Code agents in Docker. Drop a feature spec into `specs/` and LUCA automatically picks it up, spawns a Claude agent that implements the feature, commits, pushes, and opens a pull request. When reviewers request changes, LUCA automatically detects the feedback and spawns a new agent to address it.

![LUCA](luca-screenshot.png)

## Quick Start

```bash
# 1. Clone and enter the project
git clone https://github.com/alxjpzmn/luca.git && cd luca

# 2. Generate an API token and configure environment
cp env.example .env
openssl rand -hex 32  # paste the output as API_TOKEN in .env
# Edit .env — set GITHUB_TOKEN, REPO_NAME, API_TOKEN

# 3. Generate a long-lived Claude token
claude setup-token
# Complete the OAuth flow, then paste the token as CLAUDE_CODE_OAUTH_TOKEN in .env

# 4. Clone your target repo into the workspace
git clone https://github.com/youruser/your-repo.git workspace

# 5. Build and start
docker compose build
docker compose up -d

# 6. Drop a spec file — LUCA picks it up automatically
cp my-feature.md specs/
```

## Directory Structure

```
luca/
├── src/                  # Orchestrator source (TypeScript)
│   ├── index.ts          # Entrypoint, startup checks, orchestration loop
│   ├── api.ts            # Express REST API with auth + security middleware
│   ├── executor.ts       # Spawns Claude Code agent subprocesses
│   ├── database.ts       # SQLite task/log/review storage
│   ├── reviewer.ts       # PR review polling + automatic revision tasks
│   └── notify.ts         # Optional Telegram notifications
├── specs/                # Feature spec files (mounted read-only)
├── workspace/            # Target git repo (mounted read-write)
│   └── .claude/CLAUDE.md # Agent guardrails
├── data/                 # SQLite database (persisted)
├── domains.txt           # Domain whitelist (mounted read-only)
├── docker-compose.yml
├── Dockerfile
├── entrypoint.sh             # Startup: dnsmasq, iptables, git auth, privilege drop
├── generate-dnsmasq-conf.sh  # Generates dnsmasq config from domains.txt
└── env.example
```

## Authentication

LUCA uses OAuth to authenticate with Anthropic's API. There are two methods — a long-lived token (recommended) or interactive login.

### Long-lived token via `setup-token` (recommended)

The `claude setup-token` command generates a long-lived OAuth token that works reliably in headless and Docker environments without needing token refresh.

**1. Generate the token on any machine with Claude Code installed:**

```bash
claude setup-token
```

This opens an OAuth flow in your browser. Once completed, it prints a token to your terminal.

**2. Add the token to your `.env` file:**

```bash
CLAUDE_CODE_OAUTH_TOKEN=<paste-token-here>
```

**3. Start LUCA — no further auth steps needed:**

```bash
docker compose up -d
```

The token is passed to the agent subprocess via the `CLAUDE_CODE_OAUTH_TOKEN` environment variable. It does not expire and survives container restarts without a persistent volume for auth state.

### Volume note

Auth tokens from `setup-token` are passed via the environment, so no persistent volume is needed for authentication. The `claude-home` volume is still used for Claude Code's runtime config but losing it no longer requires re-authentication.

## Configuration

| Variable | Required | Description |
|---|---|---|
| `API_TOKEN` | **Yes** | Bearer token for API authentication. Generate with `openssl rand -hex 32`. Server refuses to start without it. |
| `CLAUDE_CODE_OAUTH_TOKEN` | **Yes** | Long-lived OAuth token for Claude Code. Generate with `claude setup-token`. Passed to agent subprocesses. |
| `GITHUB_TOKEN` | **Yes** | Fine-grained GitHub PAT scoped to your target repo. Passed to the agent for `gh` CLI operations. Also used by the review poller to fetch PR reviews. |
| `REPO_NAME` | **Yes** | Target repository name (e.g., `youruser/your-repo`) |
| `TG_TOKEN` | No | Telegram Bot API token for notifications (from [@BotFather](https://t.me/BotFather)) |
| `TG_CHAT_ID` | No | Telegram chat ID to receive notifications |
| `DATABASE_URL` | No | External database URL (e.g., PostgreSQL). Passed to the agent subprocess. |
| `REVIEW_POLL_INTERVAL` | No | How often to poll GitHub for PR reviews, in milliseconds (default: `60000`) |
| `MAX_REVISION_ROUNDS` | No | Maximum number of revision rounds per PR before stopping (default: `3`) |
| `VERBOSE_AGENT_LOGS` | No | Set to `1` to log full raw JSON from agent stdout instead of human-readable summaries |
| `DOCKER_HOSTS` | No | Comma-separated Docker service names to resolve via Docker DNS (e.g., `postgres`). Required when agents need to reach other containers by hostname. |
| `CONTAINER_SUBNET` | No | Docker network subnet to allow for inter-container traffic (default: `172.28.0.0/24`) |
| `WORKSPACE_PATH` | No | Container path to git repo (default: `/workspace`) |
| `SPECS_PATH` | No | Container path to spec files (default: `/specs`) |
| `DATA_PATH` | No | Container path to SQLite database (default: `/app/data`) |
| `API_PORT` | No | API listen port (default: `4000`) |

## API Endpoints

All endpoints except `/health` require a bearer token:

```
Authorization: Bearer <API_TOKEN>
```

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | No | Health check + queue stats |
| `GET` | `/api/tasks` | Yes | List all tasks |
| `GET` | `/api/tasks/:id` | Yes | Get task status + recent logs |
| `GET` | `/api/tasks/:id/logs` | Yes | Get full task logs |
| `GET` | `/api/tasks/:id/reviews` | Yes | PR review history for a task |
| `GET` | `/api/tasks/:id/comments` | Yes | PR comments for a task |
| `GET` | `/api/tasks/:id/revisions` | Yes | Revision chain (original + all revision tasks) |
| `GET` | `/api/queue` | Yes | Queue statistics |
| `GET` | `/api/specs` | Yes | List available spec files |

### Examples

```bash
# Health check (no auth needed)
curl http://localhost:4000/health

# Check task status
curl -H "Authorization: Bearer $API_TOKEN" \
  http://localhost:4000/api/tasks/task_123

# List all tasks
curl -H "Authorization: Bearer $API_TOKEN" \
  http://localhost:4000/api/tasks
```

## Writing Specs

Create markdown files in `specs/`:

```markdown
# Feature: User Profile Page

Implement a user profile page.

Requirements:
- Add GET /api/users/:id endpoint
- Return user name, email, and avatar URL
- Add input validation for the ID parameter

Acceptance Criteria:
- Endpoint returns 200 with user JSON
- Returns 404 for non-existent users
- Has unit tests
```

Save it in `specs/` and LUCA will automatically detect and queue it within 120 seconds. Each spec file is only queued once — if a task with that filename already exists (any status), it won't be re-queued.

## PR Review Loop

After an agent opens a pull request, LUCA automatically polls GitHub for reviews. When a reviewer requests changes, LUCA creates a **revision task** — a new agent run on the same branch that addresses the feedback.

### How it works

1. Agent completes a task and opens a PR → review polling begins
2. LUCA polls the PR for reviews and comments every `REVIEW_POLL_INTERVAL` ms (default: 60s)
3. A revision is triggered by either:
   - A `CHANGES_REQUESTED` review — LUCA fetches the review body and inline comments
   - A `/revise` comment on the PR — any comment starting with `/revise` followed by instructions
4. A new revision task is queued with the feedback as its spec
5. The next agent run checks out the existing branch, addresses the feedback, and pushes
6. The cycle repeats until the PR is approved, merged, closed, or `MAX_REVISION_ROUNDS` is reached

### The `/revise` command

Post a comment on any LUCA-managed PR starting with `/revise` to trigger a revision without formally requesting changes:

```
/revise Please also add input validation for the email field
```

LUCA detects these comments during polling and creates a revision task just like it would for a formal review.

### Review statuses

| Status | Meaning |
|---|---|
| `POLLING` | Actively polling for new reviews |
| `APPROVED` | Latest review approved the PR |
| `MERGED` | PR was merged |
| `CLOSED` | PR was closed without merging |
| `MAX_ROUNDS` | Revision limit reached (default: 3 rounds) |
| `NONE` | Not being polled (initial state, or handed off to revision task) |

### Notifications

Telegram notifications (if configured) are sent for: task queued, completed, failed, stuck, revision queued, PR approved, PR merged, PR closed, and max revision rounds reached.

## Security

LUCA includes multiple layers of security hardening:

### API Layer
- **Bearer token authentication** on all routes except `/health`
- **Fail-closed startup** — refuses to run without `API_TOKEN` set
- **Rate limiting** — 60 requests/minute per IP
- **Request body limit** — 1 MB max
- **Helmet** security headers (CSP, X-Frame-Options, HSTS, etc.)
- **Filesystem-only task intake** — no POST endpoint; tasks are queued by scanning local `specs/` directory

### Container Layer
- **Localhost-only port binding** (`127.0.0.1:4000`) — not accessible from LAN by default
- **Read-only root filesystem** with tmpfs for `/tmp`
- **Capabilities dropped** — `cap_drop: ALL`, only `NET_ADMIN` (iptables), `SETUID`/`SETGID` (privilege drop via gosu) added back
- **No privilege escalation** — `no-new-privileges:true`
- **Resource limits** — 4 GB memory, 2 CPUs, 256 PIDs
- **No build tools in runtime image** — `python3`, `make`, `g++` only in the build stage

### Network Whitelist
- **DNS-layer filtering via dnsmasq** — `domains.txt` controls which external domains the container can resolve. dnsmasq runs on `127.0.0.1:53` with no default upstream; only whitelisted domains get `server=/domain/8.8.8.8` directives (subdomains auto-covered). Non-whitelisted queries return REFUSED — no TCP connection is attempted and TLS is never involved.
- **iptables DNS redirect** — all DNS queries (port 53 UDP+TCP) from UID 1000 are redirected to localhost via iptables NAT. dnsmasq runs as root (UID 0) so its own upstream queries bypass the redirect.
- **nftset defense-in-depth** — dnsmasq auto-populates an nft set (`allowed`) with resolved IPs via its `nftset=` directive. A separate nftables chain only permits HTTP/HTTPS from UID 1000 to IPs in this set — raw IP connections (e.g., `curl http://93.184.216.34`) are blocked even if DNS is bypassed.
- **RFC1918 always blocked** — private network ranges are dropped before whitelist rules (defense-in-depth)
- **Backward compatible** — if `domains.txt` is not mounted, all outbound traffic is allowed (original behavior)
- **Agent awareness** — the executor injects the allowed domain list into the agent prompt so it knows what's reachable

To customize, edit `domains.txt` (one domain per line, `#` for comments) and restart the container.

### Agent Layer
- **Sanitized environment** — agent subprocess only receives `HOME`, `PATH`, `USER`, `LANG`, `WORKSPACE_PATH`, `GITHUB_TOKEN`, `DATABASE_URL`, `PLAYWRIGHT_BROWSERS_PATH`, `CHROME_PATH`. `API_TOKEN` is never passed. Auto-updater and telemetry are disabled.
- **CLAUDE.md guardrails** — soft constraints instructing the agent to stay within `/workspace`, not access sensitive directories, and not expose tokens
- **Idle timeout** — agent killed after 30 minutes of no output

## Deploying Behind Traefik

By default, the API binds to `127.0.0.1` and is only accessible from the host machine. To expose it on your network with TLS via Traefik, use the following compose file instead.

### `docker-compose.traefik.yml`

This assumes you have Traefik already running as a reverse proxy with a Docker provider and a `web` entrypoint (port 443 with TLS). Adjust labels to match your Traefik configuration.

```yaml
version: '3.8'

services:
  orchestrator:
    build:
      context: .
      dockerfile: Dockerfile
    container_name: claude-orchestrator

    volumes:
      - ./data:/app/data
      - ./workspace:/workspace
      - ./specs:/specs:ro
      - claude-home:/home/app                          # Claude auth + config
      - ./domains.txt:/app/domains.txt:ro

    environment:
      WORKSPACE_PATH: /workspace
      SPECS_PATH: /specs
      GITHUB_TOKEN: ${GITHUB_TOKEN}
      REPO_NAME: ${REPO_NAME}
      API_TOKEN: ${API_TOKEN}
      API_PORT: "4000"
      DATA_PATH: /app/data

    # No host port mapping — Traefik connects via the Docker network
    expose:
      - "4000"

    restart: unless-stopped
    stdin_open: false
    tty: false

    # Container hardening
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    cap_add:
      - NET_ADMIN
      - SETUID
      - SETGID
    read_only: true
    tmpfs:
      - /tmp:size=512m
    mem_limit: 4g
    cpus: 2
    pids_limit: 256

    healthcheck:
      test: ["CMD", "curl", "-sf", "http://localhost:4000/health"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s

    labels:
      - "traefik.enable=true"

      # Router
      - "traefik.http.routers.luca.rule=Host(`luca.yourdomain.com`)"
      - "traefik.http.routers.luca.entrypoints=websecure"
      - "traefik.http.routers.luca.tls=true"
      - "traefik.http.routers.luca.tls.certresolver=letsencrypt"

      # Service
      - "traefik.http.services.luca.loadbalancer.server.port=4000"

      # Optional: IP allowlist middleware (restrict to your LAN/VPN)
      # - "traefik.http.routers.luca.middlewares=luca-ipallowlist"
      # - "traefik.http.middlewares.luca-ipallowlist.ipallowlist.sourcerange=192.168.1.0/24,10.0.0.0/8"

    networks:
      - traefik
      - agents

volumes:
  claude-home:

networks:
  traefik:
    external: true   # Your existing Traefik network
  agents:
    driver: bridge
```

To use it:

```bash
# Instead of the default compose file
docker compose -f docker-compose.traefik.yml up -d

# Test via Traefik (TLS)
curl -H "Authorization: Bearer $API_TOKEN" \
  https://luca.yourdomain.com/api/tasks
```

Key differences from the default `docker-compose.yml`:

| | Default | Traefik |
|---|---|---|
| Port binding | `127.0.0.1:4000:4000` (host only) | `expose: 4000` (container only) |
| TLS | None | Let's Encrypt via Traefik |
| Network access | Localhost only | Via Traefik reverse proxy |
| IP restriction | N/A (localhost) | Optional IP allowlist middleware |

The bearer token is still required regardless of deployment method — Traefik adds TLS and network routing, not authentication.

## Monitoring

```bash
# Watch container logs
docker compose logs -f orchestrator

# Check health
curl http://localhost:4000/health

# Queue stats
curl -H "Authorization: Bearer $API_TOKEN" \
  http://localhost:4000/api/queue
```

## Troubleshooting

**Container won't start — "FATAL: API_TOKEN environment variable is not set"**
Set `API_TOKEN` in your `.env` file. Generate one with `openssl rand -hex 32`.

**401 Unauthorized on all requests**
Include the `Authorization: Bearer <token>` header. The `/health` endpoint is the only one that doesn't require it.

**Container crashes with read-only filesystem errors**
The container runs with `read_only: true`. If a process needs to write to a path not covered by the existing tmpfs mount (`/tmp`) or volumes (`/app/data`, `/workspace`), add another tmpfs entry in `docker-compose.yml`.

**Agent can't reach external services / DNS resolution failures**
If `domains.txt` is mounted, only listed domains can be resolved. Check that the required domain is in `domains.txt`, then restart the container (`docker compose restart`). To test: `docker compose exec orchestrator gosu app dig github.com` (should resolve) vs `docker compose exec orchestrator gosu app dig evil.com` (should return REFUSED).

**Claude authentication errors / "not logged in"**
Verify that `CLAUDE_CODE_OAUTH_TOKEN` is set in `.env` and the container was restarted after adding it. Generate a new token with `claude setup-token` if the current one is invalid.

**Agent can't push to GitHub**
Verify that `GITHUB_TOKEN` is set in `.env` and has push permissions on the target repository.

**Need a development database?**
The compose file includes an optional PostgreSQL service behind a profile. Start it with `docker compose --profile db up -d`. Set `DATABASE_URL` in `.env` to pass the connection string to agents (e.g., `postgresql://devuser:postgres@postgres:5432/luca-dev-db`).

## Runtime Tools

The Docker image includes these tools available to agents at runtime:

- **Claude Code CLI** — installed via `claude.ai/install.sh`
- **GitHub CLI** (`gh`) — for PR creation and GitHub API operations
- **Git** — version control
- **Bun** — JavaScript/TypeScript runtime and package manager
- **Playwright + Chromium** — headless browser for scraping/testing (launch with `--no-sandbox` in Docker)
- **ripgrep** (`rg`) — fast code search
- **jq** — JSON processing
- **tree** — directory listing
- **curl** — HTTP requests
- **psql** (`postgresql-client`) — PostgreSQL CLI for database operations

## License

This project is licensed under the [MIT License](LICENSE).
