# UnraidWatch — Developer Guide

Self-hostable monitoring dashboard for Unraid 7.2+ servers. Connects to Unraid's GraphQL API for live stats, Docker/VM management, log analysis, alerting, AI Detective remediation (with an optional outbound-pull companion agent), and a Nexus integration contract.

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React 18, Vite, TypeScript, React Query (`@tanstack/react-query`), React Router v6, Zustand, `vite-plugin-pwa` |
| Backend | Cloudflare Workers (Hono v4), TypeScript |
| Database | Cloudflare D1 (SQLite), binding `DB` (`database_name = "unraidwatch"`) |
| Sessions | Cloudflare KV, binding `SESSIONS` |
| Real-time | Server-Sent Events (Worker → browser every 5s, plus WebSocket container stats subscription to Unraid) |
| Notifications | Email (`https://${SMTP_HOST}/api/send` HTTP relay) + Web Push (VAPID via native Web Crypto) |
| AI | Paseo Subscription Proxy (`paseo-llm-proxy` via Cloudflare Tunnel, primary for Claude/OpenAI) with automatic fallback to user-configured Anthropic Claude / OpenAI / Google Gemini |
| Companion Agent | Node 22 TypeScript service (`agent/`, Docker image on GHCR) polling `/api/agent/*` |
| Runtime | Node 22 (managed via `.mise.toml`) |

## Repo Layout

```
unraidwatch/
├── frontend/src/
│   ├── pages/          # Dashboard, Settings, LogMonitor, DockerMonitor, Detective, Alerts, …
│   ├── components/     # layout/ (TopBar, Sidebar, ProtectedRoute), widgets/, detective/
│   ├── hooks/          # useAuth, useSSE, useUI
│   └── lib/api.ts      # Typed fetch helpers: get/post/put/patch/delete (uses VITE_API_URL)
├── worker/
│   ├── wrangler.toml   # Worker config (`unraidwatch-api`), D1 `DB`, KV `SESSIONS`, vars, crons
│   ├── scripts/        # Utility scripts (e.g. hash-password.mjs)
│   └── src/
│       ├── index.ts    # Hono app entry, cron scheduler, NexusIntegration WorkerEntrypoint
│       ├── types.ts    # Shared TypeScript interfaces (Env, UserRow, ServerConfig, …)
│       ├── routes/     # Hono route handlers (auth, server, unraid, monitors, detective*, companion, integrations, …)
│       ├── middleware/ # auth, cors
│       ├── services/   # Business logic (unraidClient, alertEngine, emailService, webPush, fixExecutor, …)
│       ├── integration/# Nexus contract, service, and token hashing
│       └── lib/        # diff, syslogUtils
├── agent/              # Outbound-pull Unraid companion agent (separate npm package, not in root workspaces)
│   ├── src/            # index.ts, config.ts, security.ts, docker.ts, shell.ts, hostInspect.ts, handlers.ts, *.test.ts
│   ├── Dockerfile
│   ├── docker-compose.yml
│   └── unraid-template.xml
├── migrations/         # Numbered D1 SQL migrations (0001_initial.sql → 0012_detective_remediation.sql)
└── .github/workflows/  # deploy-worker.yml, deploy-frontend.yml, publish-agent.yml
```

## Dev Commands

Root `package.json` manages the `frontend` and `worker` npm workspaces:

```bash
npm install            # installs frontend + worker workspaces
npm run dev:worker     # Cloudflare Worker emulator (wrangler dev, :8787)
npm run dev:frontend   # Vite React dev server (:5173, proxies /api → localhost:8787)
npm run build:frontend # tsc -b && vite build
```

Other workspace scripts:
- Worker (`cd worker`): `npm run cf-typegen` (`wrangler types`)
- Companion agent (`cd agent`, separate `package-lock.json`):
  ```bash
  npm install
  npm run build        # tsc
  npm test             # npm run build && node --test dist/**/*.test.js
  ```

Worker emulates D1 (`DB`) and KV (`SESSIONS`) locally via `wrangler dev`.

## Cron Jobs (`worker/src/index.ts` & `worker/wrangler.toml`)

| Schedule | Tasks |
|---|---|
| `* * * * *` (per-minute) | `evaluateDockerMonitors`, `evaluateLogMonitors`, `collectMetrics`, `checkServerAvailability` |
| `0 * * * *` (hourly) | `evaluateAlerts` |
| `0 7 * * *` (daily) | Queries `briefing_schedules` (currently logs scheduled users; delivery not yet wired) |

All periodic work in `scheduled()` is wrapped in `ctx.waitUntil()`. To add a new periodic task: create a service in `worker/src/services/`, import it in `worker/src/index.ts`, and add `ctx.waitUntil(yourFn(user, env))` in the matching cron block.

## Database Migrations

Files live in `migrations/` with ascending numeric prefixes (`migrations_dir = "../migrations"` in `worker/wrangler.toml`). CI applies them automatically before deploying the Worker:

```bash
cd worker && npx wrangler d1 migrations apply unraidwatch --remote
```

For local D1:
```bash
cd worker && npx wrangler d1 migrations apply unraidwatch --local
# or run a specific file directly:
cd worker && npx wrangler d1 execute unraidwatch --file ../migrations/NNNN_name.sql --local
```

New migration = next numbered file. Prefer additive changes (`ALTER TABLE … ADD COLUMN`, `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`). The `monitor_events` table is the shared audit log for `docker`, `log`, and `server_availability` monitor types.

## Deployment

GitHub Actions auto-deploys on push to `main`:
- `worker/**` or `migrations/**` → `deploy-worker.yml` (applies remote D1 migrations, then deploys Worker)
- `frontend/**` or `.github/workflows/deploy-frontend.yml` → `deploy-frontend.yml` (builds with `VITE_API_URL`, deploys to Cloudflare Pages `--project-name unraidwatch`)
- `agent/**` → `publish-agent.yml` (builds `linux/amd64,linux/arm64` Docker image and pushes to `ghcr.io/<owner>/unraidwatch-agent`)

Manual deploy from repo root:
```bash
npm run deploy:worker    # cd worker && npm run deploy (wrangler deploy)
npm run deploy:frontend  # cd frontend && npm run deploy (npm run build && wrangler pages deploy dist --project-name unraidwatch)
```

## Worker Bindings, Vars & Secrets (`worker/wrangler.toml` & `worker/src/types.ts`)

Bindings in `worker/wrangler.toml`:
- `DB` — D1 database (`unraidwatch`)
- `SESSIONS` — KV namespace

Plain `[vars]` in `worker/wrangler.toml`:
- `ENVIRONMENT` (`"production"`)
- `APP_URL` (`"https://unraidwatch.pages.dev"`)
- `PASEO_PROXY_URL` (`"https://llm.jeppesen.cc"`) — optional Unraid `paseo-llm-proxy` base URL (tried first before paid API keys)

Secrets set via `cd worker && npx wrangler secret put <NAME>`:

| Secret | Purpose |
|---|---|
| `ENCRYPTION_KEY` | Base64-encoded AES-256 key for stored Unraid + AI API keys |
| `VAPID_PUBLIC_KEY` | Web Push public key |
| `VAPID_PRIVATE_KEY` | Web Push private key |
| `VAPID_SUBJECT` | `mailto:` address for VAPID |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | Email delivery |
| `PASEO_PROXY_KEY` | Optional Bearer / `x-api-key` for `paseo-llm-proxy` (falls back to paid API key when unset or unreachable) |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | Optional Cloudflare Access Service Token headers for `PASEO_PROXY_URL` |

## Nexus Integration (contract + transport)

UnraidWatch is the single source of truth for Unraid API behaviour. Consumers such as Nexus never talk to Unraid directly and never receive the Unraid API key.

| Layer | File | Rule |
|---|---|---|
| Contract | `worker/src/integration/contract.ts` | Platform-neutral DTOs. No Cloudflare types, no `Env`, no `Request`/`Response`. camelCase, JSON-only, explicit `null`, read-only. Versioned via `CONTRACT_VERSION`. |
| Service | `worker/src/integration/nexusIntegration.ts` | All behaviour. Plain functions taking `(env, token)`. Calls `services/unraidClient` — never re-queries Unraid itself. |
| Transport | `NexusIntegration extends WorkerEntrypoint` in `worker/src/index.ts` | Delegation only. Never put logic here. |
| Tokens | `worker/src/integration/tokens.ts` | SHA-256 hash at rest (`uwk_` prefix); raw value returned once at creation. |
| Management UI | Settings → Integrations (`/settings/integrations`) | Mint and revoke consumer tokens. |

Consumers bind to it with:

```toml
services = [{ binding = "UNRAIDWATCH", service = "unraidwatch-api", entrypoint = "NexusIntegration" }]
```

The design test for any change here: *if Service Bindings disappeared tomorrow, could an HTTP controller in front of `nexusIntegration.ts` keep the DTOs and consumers unchanged?* If not, transport has leaked into the contract. Adding an HTTP transport is a small adapter, not a redesign — do not build one before it is needed.

The token alone decides which UnraidWatch account a consumer may read. Never match consumer user IDs or emails against UnraidWatch's.

## Key Patterns

- **Encryption**: All API keys stored AES-256-GCM encrypted — see `worker/src/services/encryption.ts`. Decrypt in Worker memory only; never expose to client.
- **Types**: `worker/src/types.ts` is the single source of truth — update `ServerConfig`, `UserRow`, `MonitorEvent`, etc. here when adding DB columns.
- **Notifications**: `sendEmail` (`worker/src/services/emailService.ts`) and `sendPushToUser` (`worker/src/services/webPush.ts`, prunes 404/410 subscriptions) must both be non-fatal: log on failure, don't throw. Known gap: `sendEmail` logs non-OK responses but does not yet catch a rejected `fetch`. Check `user.email_alerts` / `user.push_alerts` flags before calling.
- **Monitor cooldowns**: Docker and log monitors use `last_fired_at` + `cooldown_s` to suppress repeated alerts. Follow the same pattern in new monitors.
- **Companion agent**: Outbound-pull polling only (`agent/` authenticates with `uwag_` tokens via `/api/agent/*` and executes scoped read/write jobs for AI Detective remediation). Manage tokens under Settings → Companion (`/settings/companion`).
- **Frontend theming**: CSS variables only in `frontend/src/index.css` (no Tailwind). `TopBar.tsx` sets `data-theme="dark"|"light"` on `<html>`.
- **D1 conventions**: Timestamps as `INTEGER` via `unixepoch()`. Booleans as `INTEGER` (0/1). Per-user config tables use `UNIQUE` (or `PRIMARY KEY`) on `user_id`.
