# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What is LUCA

LUCA is a sequential task orchestrator that runs Claude Code agents in Docker. It watches a `specs/` directory for markdown feature specs, queues them, spawns a Claude Code subprocess (`claude -p --dangerously-skip-permissions`) for each task sequentially, and the agent implements the feature, commits, pushes, and opens a PR on the target repo mounted at `workspace/`.

## Commands

```bash
npm run dev          # Start with hot-reload (tsx watch)
npm run build        # Compile TypeScript (tsc → dist/)
npm start            # Run compiled output (node dist/index.js)
npm run lint         # ESLint
npm run format       # Prettier
```

Docker (production):
```bash
docker compose build && docker compose up -d
docker compose logs -f orchestrator                       # watch logs
```

## Architecture

Five source files in `src/`, all ESM (`"type": "module"` — imports use `.js` extensions):

- **index.ts** — Entrypoint. Validates `API_TOKEN` exists (fail-closed), initializes DB + executor + API server, runs the orchestration loop: scan `specs/` every 10s → queue new tasks → execute one at a time sequentially.
- **executor.ts** — `AgentExecutor.executeTask()` spawns `claude -p` as a child process with a sanitized env (only HOME, PATH, USER, LANG, WORKSPACE_PATH, CLAUDE_CODE_OAUTH_TOKEN, DATABASE_URL). Auth uses a long-lived token via `CLAUDE_CODE_OAUTH_TOKEN` env var (from `claude setup-token`). Builds a prompt from the spec content with workflow instructions. 30-minute idle timeout kills stuck agents. Extracts PR URL from stdout on success.
- **api.ts** — Express REST API. `/health` is unauthenticated; all `/api/*` routes require `Authorization: Bearer <API_TOKEN>`. Includes helmet, rate-limiting (60/min), 1MB body limit.
- **database.ts** — SQLite via `better-sqlite3`. Two tables: `tasks` (status: PENDING → IN_PROGRESS → COMPLETED/FAILED) and `task_logs`. All queries are synchronous prepared statements.
- **notify.ts** — Optional Telegram notifications (MarkdownV2) for task lifecycle events (queued/completed/failed/stuck). No-ops if `TG_TOKEN`/`TG_CHAT_ID` are unset.

## Key Design Decisions

- **Sequential execution** — only one agent runs at a time. The orchestration loop in `index.ts` awaits each task before picking up the next.
- **Filesystem-only task intake** — no POST endpoint to create tasks. Specs are picked up by scanning the `specs/` directory. Each spec file is queued exactly once (checked by `hasTaskForSpec`).
- **Sanitized agent environment** — `API_TOKEN` is never passed to the agent subprocess. Only specific env vars are forwarded.
- **Network isolation** — dnsmasq runs on `127.0.0.1:53` as a DNS filter using `domains.txt`. Only whitelisted domains get upstream resolvers (`server=/domain/8.8.8.8`); all other queries return NXDOMAIN. iptables redirects DNS (port 53) from UID 1000 to dnsmasq. As defense-in-depth, dnsmasq populates an nft set (`allowed`) with resolved IPs via `nftset=`, and a separate nftables chain blocks HTTP/HTTPS from UID 1000 to any IP not in the set (prevents raw-IP bypass). `entrypoint.sh` starts dnsmasq and sets iptables/nft rules as root before dropping to user `app` via `gosu`.
- **Agent guardrails via prompt** — security constraints for spawned agents (filesystem restrictions, env var protections, no system package installs) are injected into the prompt by `buildConstraints()` in `executor.ts`. This keeps the target repo's own `.claude/` directory (CLAUDE.md, commands, skills) untouched.

## TypeScript Config

- Target: ES2020, strict mode, `noUnusedLocals` + `noUnusedParameters` enabled
- ESLint: `@typescript-eslint/no-explicit-any` is warn, unused vars error (except `_`-prefixed args)

## Environment Variables

Required: `API_TOKEN`, `GITHUB_TOKEN`, `REPO_NAME`, `CLAUDE_CODE_OAUTH_TOKEN`. Optional: `TG_TOKEN`, `TG_CHAT_ID`, `WORKSPACE_PATH`, `SPECS_PATH`, `DATA_PATH`, `API_PORT`, `DATABASE_URL`.
