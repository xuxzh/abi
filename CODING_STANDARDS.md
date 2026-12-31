# Coding Standards (Review Guide)

This document holds judgement-call standards checked during `/code-review`. Mechanical rules live in `eslint.config.mjs`, `tsconfig.base.json`, and automated tests.

## Connection & Security Validation
- When restricting a database or outbound URL by host, validate driver-level query parameter overrides too (e.g., `pg` honours `?host=` and `?hostaddr=`, which bypass `new URL(url).hostname`).
- Treat discrete env vars (like `POSTGRES_*`) as an explicit override only when a non-empty value is supplied; empty-string template placeholders must not shadow a valid URL.
- Redact secrets, tokens, and multi-dialect DB URLs before emitting errors to clients or stderr.

## Module Ownership Inside `apps/api/src/core`
- Place cross-cutting helpers in neutral modules (`core/security/`, `core/database/postgres-version.ts`), not inside HTTP filters or the migration runner.
- Keep `core/database` and `core/config` independent of `core/http`.
- Share validation schemas and normalization helpers across sibling entrypoints (`loadAppConfig` / `loadDatabaseConfig`, `loadMigrationFiles` / `diffMigrations`) so rules cannot drift.

## Tests & Evidence
- Integration tests must require an explicit isolated test DB env var (`ABI_TEST_DB_URL`) and strip ambient discrete DB env vars (`POSTGRES_*`) when spawning child CLI processes.
- Keep verification counts in `docs/migration.md` aligned with the actual tests executed, and label mocked vs real-DB vs real-LLM results separately.
