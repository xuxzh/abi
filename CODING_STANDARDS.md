# Coding Standards (Review Guide)

This document holds judgement-call standards checked during `/code-review`. Mechanical rules live in `eslint.config.mjs`, `tsconfig.base.json`, and automated tests.

## Connection & Security Validation
- When restricting a database or outbound URL by host, validate driver-level query parameter overrides too (e.g., `pg` honours `?host=` and `?hostaddr=`, which bypass `new URL(url).hostname`).
- When probing a saved connection while reusing its stored secret (ID provided, secret omitted), verify `host`/`port`/`username` match the stored config and reject TLS downgrade *before* decrypting the secret.
- Treat discrete env vars (like `POSTGRES_*`) as an explicit override only when a non-empty value is supplied; empty-string template placeholders must not shadow a valid URL.
- Redact secrets, tokens, and multi-dialect DB URLs before emitting errors to clients or stderr.
- When translating network/outbound errors in a wrapper (e.g., `createSafeFetch`), preserve a sanitized failure classification (`cause: { code }`) for downstream retry policy without leaking host/port/secrets.

## Module Ownership Inside `apps/api/src/core`
- Place cross-cutting helpers in neutral modules (`core/security/`, `core/clock/rate-limit-window.ts`, `core/database/postgres-version.ts`, `core/database/pg-helpers.ts`, `core/http/mutation-meta.ts`), not inside HTTP filters, the migration runner, or business modules. Reuse `pg-helpers.ts` (`toIsoString`, `isPgUniqueViolation`, `escapeLikePattern`, `unpackMutationRows`, `buildMutationMeta`). Note: TypeORM returns `[rows, affectedCount]` for raw `UPDATE/DELETE ... RETURNING` in PG, so always unwrap rows with `unpackMutationRows`.
- Keep `core/database` and `core/config` independent of `core/http`.
- Share validation schemas and normalization helpers across sibling entrypoints (`loadAppConfig` / `loadDatabaseConfig`, `loadMigrationFiles` / `diffMigrations`) so rules cannot drift.

## Auth, Rate Limiting, State & Copy
- Check authorization (`Resource Grant` / permission) *before* existence lookups (`SELECT id ...`) on single-resource endpoints so unauthorized callers cannot distinguish `404` from `403`.
- For cross-database removals (platform DB + external/demo DB), commit the platform DB delete and grant revocation transaction first, drain connection pools, and then drop external objects.
- Never derive singleton lifecycle state (such as `hasDemoSource`) from filtered or paginated list `items`; query it independently, and render mutation success banners outside keyed/remounting form children.
- Clear auth/refresh cookies only on explicit auth rejection (`UnauthorizedException`), never on transient DB or server errors.
- Keep in-memory rate-limit maps bounded against active-key floods (sweep expired entries, then evict oldest).
- Keep user-facing `i18n` copy aligned with `GLOSSARY.md` (`User`, not `Account`).
- Emit SSE terminal events and in-process invalidation notifications only *after* `runInTransaction` commits; return the event payload from the transaction callback so rollbacks never leak phantom events.
- When aggregating usage or cost across multiple model attempts, mark the summary `partial` or `unknown` if any attempt lacks usage/price; never silently omit missing attempts.
- In SQL static analysis / Egress Gate code, always merge inner `outputBindings.sourceColumns` from scalar, nested, `CASE`/`COALESCE`, and `ARRAY` subqueries back into the outer expression reference set so `block_egress`, masking, and aggregation checks cannot be bypassed.
- For policy-gated persisted results, compute egress policy/decision/column snapshots *before* a single `INSERT` (never insert a placeholder status and patch it later). Multi-turn history revalidation must persist applied column masking snapshots (`egress_modes_applied`) and fail closed when a column tightens (including `inherit → masked`) or the snapshot is absent.

## Tests & Evidence
- Integration tests must require an explicit isolated test DB env var (`ABI_TEST_DB_URL`) and strip ambient discrete DB env vars (`POSTGRES_*`) when spawning child CLI processes.
- Under a frozen clock, never assert audit row order by position (`rows[0]`) when `id` is a random UUID; match by business fields (e.g., `toContainEqual`).
- Keep verification counts in `docs/migration.md` aligned with the actual tests executed, and label mocked vs real-DB vs real-LLM results separately.
