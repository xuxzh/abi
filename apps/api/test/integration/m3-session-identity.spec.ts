import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthTokenResponse } from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations, loadMigrationFiles } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { sha256Hex } from '../../src/identity/token.util.js';

const { Pool } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error(
    'ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 test database (never falls back to abi_dev).',
  );
}
const DB_URL: string = TEST_DB_URL;

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');

function getSetCookieHeaders(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

function extractCookiePair(response: Response, cookieName: string): string | null {
  for (const header of getSetCookieHeaders(response)) {
    const firstPart = header.split(';')[0]?.trim();
    if (firstPart?.startsWith(`${cookieName}=`)) {
      return firstPart;
    }
  }
  return null;
}

function rawTokenFromCookiePair(cookiePair: string): string {
  const idx = cookiePair.indexOf('=');
  return idx >= 0 ? cookiePair.slice(idx + 1) : '';
}

async function applyMigrationSql(pool: pg.Pool, sql: string): Promise<void> {
  await pool.query(sql);
}

describe('M3-1 (Q42) stable session identity, refresh rotation history & replay detection', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let currentNowMs: number;

  const mutableClock: Clock = {
    now: () => new Date(currentNowMs),
  };

  async function startApp(overrides: Partial<AppConfig> = {}): Promise<{
    app: INestApplication;
    baseUrl: string;
  }> {
    const testConfig: AppConfig = {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm3-session-test-jwt-secret-key-min-32-bytes!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      bootstrapAdminToken: 'm3-session-bootstrap-token-secret',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      ...overrides,
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(testConfig)
      .overrideProvider(CLOCK)
      .useValue(mutableClock)
      .compile();

    const app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.listen(0, '127.0.0.1');
    const baseUrl = await app.getUrl();
    return { app, baseUrl };
  }

  async function resetInstanceState(): Promise<void> {
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_user_invitation');
    await adminPool.query('DELETE FROM abi_user_session_refresh_history');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_user');
  }

  async function bootstrapAdmin(baseUrl: string, password = 'StrongPassword!99') {
    const res = await fetch(`${baseUrl}/api/v1/setup/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bootstrapToken: 'm3-session-bootstrap-token-secret',
        username: 'admin',
        displayName: 'Platform Admin',
        password,
      }),
    });
    expect(res.status).toBe(201);
    const cookie = extractCookiePair(res, 'abi_refresh_token');
    expect(cookie).toBeTruthy();
    const payload = ((await res.json()) as { data: AuthTokenResponse }).data;
    return { payload, cookie: cookie! };
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: DB_URL, max: 6 });
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t1-'));
    await applyMigrations(adminPool, MIGRATIONS_DIR);
  });

  beforeEach(async () => {
    currentNowMs = Date.parse('2026-12-31T10:00:00.000Z');
    await resetInstanceState();
  });

  afterAll(async () => {
    await resetInstanceState();
    await adminPool.end();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it('keeps sid stable across double rotation, keeps older access tokens valid until expiry, stores only hashes, and revokes the family on first-gen replay', async () => {
    const { app, baseUrl } = await startApp();
    try {
      const boot = await bootstrapAdmin(baseUrl);
      const loginSid = boot.payload.sessionId;
      const at1 = boot.payload.accessToken;
      const cookieT1 = boot.cookie;
      const rawT1 = rawTokenFromCookiePair(cookieT1);

      // Refresh 1: T1 -> T2 (same sid)
      const r1 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieT1 },
      });
      expect(r1.status).toBe(200);
      const cookieT2 = extractCookiePair(r1, 'abi_refresh_token')!;
      const rawT2 = rawTokenFromCookiePair(cookieT2);
      const bodyT2 = ((await r1.json()) as { data: AuthTokenResponse }).data;
      expect(bodyT2.sessionId).toBe(loginSid);
      expect(rawT2).not.toBe(rawT1);

      // Another tab holding AT1 MUST still succeed (PG re-check passes because sid is still active).
      const tab1MeAfterR1 = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${at1}` },
      });
      expect(tab1MeAfterR1.status).toBe(200);

      // Refresh 2: T2 -> T3 (same sid)
      const r2 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieT2 },
      });
      expect(r2.status).toBe(200);
      const cookieT3 = extractCookiePair(r2, 'abi_refresh_token')!;
      const rawT3 = rawTokenFromCookiePair(cookieT3);
      const bodyT3 = ((await r2.json()) as { data: AuthTokenResponse }).data;
      expect(bodyT3.sessionId).toBe(loginSid);
      expect(rawT3).not.toBe(rawT2);
      expect(rawT3).not.toBe(rawT1);

      // Still only 1 session row with stable sid, and only SHA-256 hashes stored (never raw tokens).
      const sessionRows = await adminPool.query<{
        id: string;
        refresh_token_hash: string;
        previous_refresh_token_hash: string | null;
      }>('SELECT id, refresh_token_hash, previous_refresh_token_hash FROM abi_user_session');
      expect(sessionRows.rows).toHaveLength(1);
      expect(sessionRows.rows[0]?.id).toBe(loginSid);
      expect(sessionRows.rows[0]?.refresh_token_hash).toBe(sha256Hex(rawT3));
      expect(sessionRows.rows[0]?.previous_refresh_token_hash).toBe(sha256Hex(rawT2));
      expect(sessionRows.rows[0]?.refresh_token_hash).not.toBe(rawT3);

      const historyRows = await adminPool.query<{ refresh_token_hash: string; session_id: string }>(
        'SELECT refresh_token_hash, session_id FROM abi_user_session_refresh_history ORDER BY rotated_at ASC',
      );
      const historyHashes = historyRows.rows.map((r) => r.refresh_token_hash);
      expect(historyHashes).toContain(sha256Hex(rawT1));
      expect(historyHashes).toContain(sha256Hex(rawT2));
      expect(historyHashes).not.toContain(rawT1);
      expect(historyHashes).not.toContain(rawT2);
      expect(historyRows.rows.every((r) => r.session_id === loginSid)).toBe(true);

      // AT1 and AT3 both still work before replay.
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${at1}` },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${bodyT3.accessToken}` },
          })
        ).status,
      ).toBe(200);

      // Replay first-generation token T1 -> 401 + Access Audit + immediate family revocation.
      const replayRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieT1 },
      });
      expect(replayRes.status).toBe(401);
      const replayBody = (await replayRes.json()) as { errorCode: string; messageKey: string };
      expect(replayBody.errorCode).toBe('UNAUTHORIZED');
      expect(replayBody.messageKey).toBe('auth.refreshTokenReused');

      const auditRows = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM abi_access_log
         WHERE event_type = 'auth.refresh' AND outcome = 'denied' AND reason_code = 'REFRESH_TOKEN_REUSED'`,
      );
      expect(Number(auditRows.rows[0]?.count)).toBe(1);

      // Both AT1, AT3, and T3 must be immediately rejected.
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${at1}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${bodyT3.accessToken}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/refresh`, {
            method: 'POST',
            headers: { Cookie: cookieT3 },
          })
        ).status,
      ).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('backfills rotated M1 refresh tokens during migration 0004 upgrade and recognizes active + rotated legacy records', async () => {
    const { app, baseUrl } = await startApp();
    try {
      const boot = await bootstrapAdmin(baseUrl);
      const userId = boot.payload.user.id;
      const activeSessionId = boot.payload.sessionId;
      const familyRes = await adminPool.query<{ token_family_id: string }>(
        'SELECT token_family_id FROM abi_user_session WHERE id = $1',
        [activeSessionId],
      );
      const familyId = familyRes.rows[0]!.token_family_id;

      // Simulate a pre-upgrade M1 rotated row belonging to the same token_family_id.
      const legacyRotatedRaw = 'legacy-m1-rotated-token-value-123456';
      const legacyRotatedHash = createHash('sha256').update(legacyRotatedRaw).digest('hex');
      await adminPool.query(
        `INSERT INTO abi_user_session (
           user_id, token_family_id, refresh_token_hash, expires_at, revoked_at, revoke_reason
         ) VALUES ($1, $2, $3, now() + interval '1 day', now() - interval '1 hour', 'rotated')`,
        [userId, familyId, legacyRotatedHash],
      );

      // Re-run migration 0004 backfill SQL directly to verify upgrade idempotency & backfill.
      const mig0004 = loadMigrationFiles(MIGRATIONS_DIR).find((m) => m.filename.startsWith('0004_'));
      expect(mig0004).toBeTruthy();
      await applyMigrationSql(adminPool, mig0004!.sql);

      const backfilled = await adminPool.query<{ token_family_id: string }>(
        'SELECT token_family_id FROM abi_user_session_refresh_history WHERE refresh_token_hash = $1',
        [legacyRotatedHash],
      );
      expect(backfilled.rows[0]?.token_family_id).toBe(familyId);

      // Active legacy session refreshes cleanly and keeps its sid.
      const r1 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: boot.cookie },
      });
      expect(r1.status).toBe(200);
      const cookieT2 = extractCookiePair(r1, 'abi_refresh_token')!;
      expect(cookieT2).not.toBe(boot.cookie);
      const bodyT2 = ((await r1.json()) as { data: AuthTokenResponse }).data;
      expect(bodyT2.sessionId).toBe(activeSessionId);

      // Replaying the pre-upgrade rotated token revokes the upgraded active session immediately.
      const replayLegacy = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: `abi_refresh_token=${legacyRotatedRaw}` },
      });
      expect(replayLegacy.status).toBe(401);
      expect(((await replayLegacy.json()) as { messageKey: string }).messageKey).toBe(
        'auth.refreshTokenReused',
      );

      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${bodyT2.accessToken}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/refresh`, {
            method: 'POST',
            headers: { Cookie: cookieT2 },
          })
        ).status,
      ).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('changes sid on password change, revokes other devices, and detects replay of pre-change rotated refresh tokens', async () => {
    const { app, baseUrl } = await startApp();
    const oldPassword = 'InitialPassword!1';
    const newPassword = 'ChangedStrong#2027';

    try {
      const device1 = await bootstrapAdmin(baseUrl, oldPassword);
      const origSid = device1.payload.sessionId;
      const cookieT1 = device1.cookie;

      // Refresh Device 1 once: T1 -> T2 (same sid = origSid)
      const r1 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieT1 },
      });
      expect(r1.status).toBe(200);
      const cookieT2 = extractCookiePair(r1, 'abi_refresh_token')!;
      expect(cookieT2).not.toBe(cookieT1);
      const bodyT2 = ((await r1.json()) as { data: AuthTokenResponse }).data;
      expect(bodyT2.sessionId).toBe(origSid);

      // Device 2 logs in independently.
      const d2Login = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: oldPassword }),
      });
      expect(d2Login.status).toBe(200);
      const d2Cookie = extractCookiePair(d2Login, 'abi_refresh_token')!;
      const d2Body = ((await d2Login.json()) as { data: AuthTokenResponse }).data;

      // Device 1 changes password -> MUST change sid, revoke Device 2, keep family history.
      const changeRes = await fetch(`${baseUrl}/api/v1/auth/password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bodyT2.accessToken}`,
        },
        body: JSON.stringify({ currentPassword: oldPassword, newPassword }),
      });
      expect(changeRes.status).toBe(200);
      const cookieT3 = extractCookiePair(changeRes, 'abi_refresh_token')!;
      const changed = ((await changeRes.json()) as { data: AuthTokenResponse }).data;
      expect(changed.sessionId).not.toBe(origSid);

      // Old Device 1 access token and Device 2 credentials are immediately rejected.
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${bodyT2.accessToken}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${d2Body.accessToken}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/refresh`, {
            method: 'POST',
            headers: { Cookie: d2Cookie },
          })
        ).status,
      ).toBe(401);

      // Replaying pre-change rotated token T1 MUST revoke the new session too.
      const replayT1 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieT1 },
      });
      expect(replayT1.status).toBe(401);
      expect(((await replayT1.json()) as { messageKey: string }).messageKey).toBe(
        'auth.refreshTokenReused',
      );

      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${changed.accessToken}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/v1/auth/refresh`, {
            method: 'POST',
            headers: { Cookie: cookieT3 },
          })
        ).status,
      ).toBe(401);
    } finally {
      await app.close();
    }
  });
});
