# Agent Log

## 2026-11-30
- **Agent used**: Gemini 4 Hydrogen (High)
- **Summary of changes**:
  - Consolidated developer and agent guidance into `AGENTS.md` as the single source of truth, fact-checked against `package.json`, `worker/wrangler.toml`, `worker/src/`, `frontend/`, `agent/`, `migrations/`, and `.github/workflows/`.
  - Replaced `CLAUDE.md` with an `@AGENTS.md` redirect stub.
  - Created `docs/AGENT_LOG.md`.
- **Current project state**:
  - Monorepo with `frontend/` (React 18 + Vite PWA on Cloudflare Pages) and `worker/` (Hono v4 API on Cloudflare Workers with D1 `DB`, KV `SESSIONS`, SSE, crons, and `NexusIntegration` WorkerEntrypoint) in root npm workspaces, plus `agent/` (standalone Node 22 TypeScript companion agent published via `publish-agent.yml` to GHCR).
  - D1 migrations span `0001_initial.sql` through `0012_detective_remediation.sql` (including Nexus integration tokens and AI Detective remediation / companion agent tables).
- **Gotchas / Decisions**:
  - `wrangler.toml` lives under `worker/` (`migrations_dir = "../migrations"`), so Wrangler D1/deploy commands must run from `worker/` (or via root npm scripts).
  - `agent/` is not part of root `package.json` workspaces and has its own `package-lock.json`.
  - Daily briefing cron (`0 7 * * *`) currently only logs matching `briefing_schedules` rows rather than delivering briefings.
- **Next steps**:
  - Review and merge `chore/unify-agent-docs` into `main` when ready.

## 2026-11-30 — Supervisor review corrections
- **Agent used:** Claude Opus 5.5 (Supervisor)
- **Summary of changes:**
  - Restored the rule that `sendEmail` must not throw, noting the known gap in the code (not fixed here).
- **Gotchas/Decisions:** Applied after owner review; documentation only.
- **Next steps:** Review and merge `chore/unify-agent-docs`.

## 2026-12-18 — Wire `paseo-llm-proxy` with automatic paid-API fallback
- **Agent used:** Antigravity (Gemini 4 Neon)
- **Summary of changes:**
  - Added `worker/src/services/paseoProxy.ts` (`fetchAnthropicWithFallback`, `fetchOpenAiWithFallback`) that tries `PASEO_PROXY_URL` (`https://llm.jeppesen.cc`) with `PASEO_PROXY_KEY` + Cloudflare Access Service Token headers first, and automatically falls back to direct paid Anthropic/OpenAI APIs on any network error, timeout, or non-OK response (403/429/5xx).
  - Wired all AI call sites (`worker/src/services/aiClient.ts`, `worker/src/routes/ai.ts`, `worker/src/routes/detective.ts`, `worker/src/routes/detectiveFix.ts`) through `paseoProxy.ts` and made prefilled JSON extraction resilient to full JSON responses from Paseo.
  - Added `PASEO_PROXY_URL` to `worker/wrangler.toml` and optional Paseo/CF Access bindings to `worker/src/types.ts` and `AGENTS.md`.
- **Gotchas / Decisions:**
  - If `PASEO_PROXY_KEY` is not set as a Worker secret, all requests go straight to the user's configured paid API key with zero overhead.
  - Set `PASEO_PROXY_KEY`, `CF_ACCESS_CLIENT_ID`, and `CF_ACCESS_CLIENT_SECRET` via `wrangler secret put` before deploying.
- **Next steps:** Set the three Worker secrets on `unraidwatch-api` and push/deploy `worker/`.

## 2026-12-19 — AI Provider UI Paseo status card & documentation update
- **Agent used:** Antigravity (Gemini 4 Neon)
- **Summary of changes:**
  - Added `checkPaseoProxyStatus()` in `worker/src/services/paseoProxy.ts` and `GET /api/ai-config/proxy-status` in `worker/src/routes/aiConfig.ts`.
  - Updated **Settings → AI Provider** (`frontend/src/pages/Settings.tsx`) with a live **Paseo Subscription Proxy (Primary)** status card (endpoint, active providers, default model, **Test connection** button) and labeled the form below **Paid Fallback Provider** when Paseo is configured.
  - Created `README.md` and `docs/DECISIONS.md`, and updated `AGENTS.md` to document the Paseo proxy architecture and secrets.
- **Gotchas / Decisions:** None; both Worker and Frontend deployed cleanly via GitHub Actions.
- **Next steps:** Mirror the same Paseo proxy + status UI pattern into `pcwatch`.
