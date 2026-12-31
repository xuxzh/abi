# ABI Development Guide

ABI (Agentic Business Intelligence) is an independent, open-source-first, AI-native BI platform.
Formal specs live in `docs/` (`product.md`, `architecture.md`, `roadmap.md`, `migration.md`, `decisions/0001-product-and-architecture.md`).

## Layout & Dependency Direction
- `packages/shared` (`@abi/shared`): cross-app Zod 4 contracts and pure shared rules only. Never import from `apps/*`.
- `apps/api` (`@abi/api`): NestJS modular monolith (pure ESM).
  - `src/core`: config, PG 18 pool/TypeORM/migrations, HTTP envelope/errors, health. Must not import business modules.
  - Business modules (added by milestone): `identity`, `models`, `data`, `agent`, `pages`, `mcp`, `system`.
  - Agent tools and MCP call business modules directly; business modules must not depend on Pi or frontend state.
- `apps/web` (`@abi/web`): React 19, Vite 8, Tailwind v4, TanStack Router/Query, Zustand, isolated sandbox (M5+).
- `apps/e2e` (`@abi/e2e`): Playwright E2E tests.
- `deploy/`, `scripts/`: container init, PostgreSQL hardening, Nginx config, dev launcher.

## Hard Constraints (Never Bypass)
1. **Business databases are strictly read-only.** Never add write/DDL/approval paths for business sources.
2. **Platform database is embedded PostgreSQL 18 only.** Do not add external platform DB config, DM platform drivers, `synchronize: true`, or startup auto-migration.
3. **Authorization & disclosure are server-side.** Enforce three independent checks: user query access, model egress policy, and page reader disclosure. Client menus, model text, and tool args never grant access.
4. **No unrestricted execution.** Never add general shell, arbitrary server code execution, dynamic package install, or old AI SDK / legacy report-board branches.
5. **Sandbox isolation.** Generated React/TSX runs only in the isolated origin sandbox. Never fall back to executing generated code in the main app origin.
6. **Secrets & data safety.** Never commit secrets, tokens, real customer samples, or reference-repo files. Never echo credentials in logs, errors, or API responses.

## Working With `report-platform` (Reference Only)
- Reference repo is read-only. Never modify its files, branches, worktrees, configs, or running services.
- Selective migration only (no bulk copying, no git history merge, no backward compatibility). Record exact source SHA and changes in `docs/migration.md`.

## Commands
Source of truth is `package.json`. Key non-obvious workflows:
- `pnpm dev`: start isolated dev PG 18 (`127.0.0.1:55400`), apply migrations, watch `shared`, run `api` (`3400`) & `web` (`5400`).
- `pnpm check`: default gate (`lint`, `typecheck`, unit `test`, `build`; no live DB/LLM needed).
- `pnpm test:ai` / `pnpm test:ai:real`: deterministic offline dual-protocol mock eval vs explicitly authorized live LLM endpoint.
- `pnpm test:integration:docker`: spawns isolated non-superuser PG 18 + `abi_demo` via `scripts/with-ephemeral-pg.mjs`.
- `pnpm test:e2e:m{1..4}:docker`: full-stack Playwright E2E against isolated built stack (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` optional).
- `pnpm --filter @abi/api test:dialects`: real Docker dialect container tests (PG 18, MySQL 8.4, SQL Server 2022).
- `pnpm db:migrate` / `pnpm db:migrate:status`: run or inspect PG 18 migrations.
- `docker compose up -d`: full local stack (`8480` web/api, `8481` sandbox placeholder; PG internal only).

## Code & Testing Rules
- Prefer the simplest implementation that satisfies the current milestone. No speculative abstractions or unused config flags.
- Pure ESM across the monorepo (`"type": "module"`). Keep relative TS imports explicit with `.js` extensions in NodeNext packages.
- File size cues (review prompts, not hard gates): <300 ideal, 300-500 fine, >500 check cohesion, >800 split if clearer.
- Write tests for observable behavior and refusal paths (unauthorized, invalid input, conflict, rollback, cancellation). Keep real-DB, real-LLM, and mocked results explicitly labeled.
- Do not claim unrun checks passed. State explicitly what was verified and what was not.
- Remove temporary debug output before finishing.

## Engineering Safety & Git
- Do not push, merge to `main`, release, deploy, or run destructive commands (`rm -rf`, hard reset, drop/truncate, volume wipe) without explicit confirmation.
- Use Conventional Commits. Keep cross-app contract changes (`packages/shared`) aligned with API, Web, and tests in the same change.

## Agent skills

### Issue tracker

GitHub Issues in `xuxzh/abi` via `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default canonical labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` + `docs/decisions/`, also checking `docs/adr/`). See `docs/agents/domain.md`.

### Coding standards

Judgement-call review rules live in `CODING_STANDARDS.md`. Read it during `/code-review`.
