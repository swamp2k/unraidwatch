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
