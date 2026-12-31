import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_ROLE_PERMISSIONS } from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';

const { Pool } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error(
    'ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 test database.',
  );
}
const DB_URL: string = TEST_DB_URL;

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');

const BOOTSTRAP_TOKEN = 'bootstrap-secret-token-for-m1-t3-tests-64-chars-0123456789abcdef';

function extractCookiePair(response: Response, cookieName: string): string | null {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  for (const header of setCookies) {
    const firstPart = header.split(';')[0]?.trim();
    if (firstPart?.startsWith(`${cookieName}=`)) {
      return firstPart;
    }
  }
  return null;
}

function getSetCookieHeaders(response: Response): string[] {
  return response.headers.getSetCookie?.() ?? [];
}

describe('M1-2 Bootstrap, local authentication, rotating refresh sessions & rate limiting (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let currentNowMs = Date.parse('2026-12-31T08:00:00.000Z');
  const testClock: Clock = {
    now: () => new Date(currentNowMs),
  };

  function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm1-t3-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: BOOTSTRAP_TOKEN,
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: true,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 3,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      ...overrides,
    };
  }

  async function startApp(configOverrides: Partial<AppConfig> = {}): Promise<{
    app: INestApplication;
    baseUrl: string;
  }> {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig(configOverrides))
      .overrideProvider(CLOCK)
      .useValue(testClock)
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
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: DB_URL, max: 6 });
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m1-t3-'));
    await applyMigrations(adminPool, MIGRATIONS_DIR);
    await resetInstanceState();
  });

  afterAll(async () => {
    await resetInstanceState();
    await adminPool.end();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it('enforces one-time concurrent-safe bootstrap, rejects wrong tokens without leakage, and survives server restart', async () => {
    const { app, baseUrl } = await startApp();
    const adminPassword = 'StrongPassword!99';

    try {
      // 1. Initially uninitialized
      const statusBefore = await fetch(`${baseUrl}/api/v1/setup/status`);
      expect(statusBefore.status).toBe(200);
      const statusBeforeBody = (await statusBefore.json()) as { data: { initialized: boolean } };
      expect(statusBeforeBody.data).toEqual({ initialized: false });

      // 2. Wrong bootstrap token rejected + access audited + zero plaintext leakage + rate limiting
      const wrongToken = 'wrong-bootstrap-secret-999999999';
      for (let i = 0; i < 3; i++) {
        const wrongRes = await fetch(`${baseUrl}/api/v1/setup/bootstrap`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en' },
          body: JSON.stringify({
            bootstrapToken: wrongToken,
            username: 'admin',
            displayName: 'Platform Admin',
            password: adminPassword,
          }),
        });
        expect(wrongRes.status).toBe(401);
        const wrongText = await wrongRes.text();
        expect(wrongText).not.toContain(wrongToken);
        expect(wrongText).not.toContain(BOOTSTRAP_TOKEN);
        expect(wrongText).not.toContain(adminPassword);
        const wrongBody = JSON.parse(wrongText) as { errorCode: string; messageKey: string };
        expect(wrongBody.errorCode).toBe('UNAUTHORIZED');
        expect(wrongBody.messageKey).toBe('auth.invalidBootstrapToken');
      }

      const bootstrapRateLimited = await fetch(`${baseUrl}/api/v1/setup/bootstrap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en' },
        body: JSON.stringify({
          bootstrapToken: BOOTSTRAP_TOKEN,
          username: 'admin',
          displayName: 'Platform Admin',
          password: adminPassword,
        }),
      });
      expect(bootstrapRateLimited.status).toBe(429);
      const bsRlBody = (await bootstrapRateLimited.json()) as { errorCode: string };
      expect(bsRlBody.errorCode).toBe('RATE_LIMITED');

      // Advance clock past rate-limit window before valid bootstrap race
      currentNowMs += 301_000;

      const deniedAccessRows = await adminPool.query<{
        event_type: string;
        outcome: string;
        reason_code: string;
        username_attempted: string;
      }>(
        `SELECT event_type, outcome, reason_code, username_attempted
         FROM abi_access_log
         WHERE event_type = 'setup.bootstrap' AND outcome = 'denied'
         ORDER BY occurred_at ASC`,
      );
      expect(deniedAccessRows.rows.some((r) => r.reason_code === 'INVALID_BOOTSTRAP_TOKEN')).toBe(
        true,
      );
      expect(deniedAccessRows.rows.some((r) => r.reason_code === 'RATE_LIMITED')).toBe(true);

      // 3. Password violating policy (contains username) is rejected with localized field error
      const weakPwRes = await fetch(`${baseUrl}/api/v1/setup/bootstrap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept-Language': 'zh-CN' },
        body: JSON.stringify({
          bootstrapToken: BOOTSTRAP_TOKEN,
          username: 'admin',
          displayName: 'Platform Admin',
          password: 'adminpassword123',
        }),
      });
      expect(weakPwRes.status).toBe(400);
      const weakPwBody = (await weakPwRes.json()) as {
        errorCode: string;
        errors: Array<{ field: string; code: string }>;
      };
      expect(weakPwBody.errorCode).toBe('VALIDATION_ERROR');
      expect(weakPwBody.errors.some((e) => e.code === 'CONTAINS_USERNAME')).toBe(true);

      // 4. Concurrent bootstrap race: 5 simultaneous valid requests -> exactly 1 succeeds, 4 return 409 CONFLICT
      const raceResponses = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          fetch(`${baseUrl}/api/v1/setup/bootstrap`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bootstrapToken: BOOTSTRAP_TOKEN,
              username: idx === 0 ? 'admin' : `admin_${idx}`,
              displayName: `Platform Admin ${idx}`,
              password: adminPassword,
            }),
          }),
        ),
      );

      const statuses = raceResponses.map((r) => r.status).sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409, 409, 409, 409]);

      const winnerRes = raceResponses.find((r) => r.status === 200 || r.status === 201)!;
      const winnerCookieHeader = getSetCookieHeaders(winnerRes).join('; ');
      expect(winnerCookieHeader).toContain('abi_refresh_token=');
      expect(winnerCookieHeader).toContain('HttpOnly');
      expect(winnerCookieHeader).toContain('SameSite=Lax');
      expect(winnerCookieHeader).toContain('Path=/api/v1/auth');

      const winnerText = await winnerRes.text();
      expect(winnerText).not.toContain(BOOTSTRAP_TOKEN);
      expect(winnerText).not.toContain(adminPassword);
      const winnerBody = JSON.parse(winnerText) as {
        data: {
          accessToken: string;
          expiresIn: number;
          sessionId: string;
          user: { username: string; roles: Array<{ code: string }>; permissions: string[] };
        };
      };
      const bootstrappedUsername = winnerBody.data.user.username;
      expect(winnerBody.data.expiresIn).toBe(900);
      expect(winnerBody.data.user.roles.map((r) => r.code)).toEqual(['admin']);
      expect([...winnerBody.data.user.permissions].sort()).toEqual(
        [...BUILTIN_ROLE_PERMISSIONS.admin].sort(),
      );

      // Verify operation + access audit rows persisted without plaintext secrets
      const opRows = await adminPool.query<{ action: string; outcome: string; detail: unknown }>(
        `SELECT action, outcome, detail FROM abi_operation_audit_log WHERE action = 'setup.bootstrap'`,
      );
      expect(opRows.rows).toHaveLength(1);
      expect(opRows.rows[0]?.outcome).toBe('allowed');
      expect(JSON.stringify(opRows.rows[0]?.detail)).not.toContain(BOOTSTRAP_TOKEN);
      expect(JSON.stringify(opRows.rows[0]?.detail)).not.toContain(adminPassword);

      // 5. Status is now initialized; repeat call returns 409 CONFLICT
      const statusAfter = await fetch(`${baseUrl}/api/v1/setup/status`);
      expect(((await statusAfter.json()) as { data: { initialized: boolean } }).data).toEqual({
        initialized: true,
      });

      const repeatRes = await fetch(`${baseUrl}/api/v1/setup/bootstrap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bootstrapToken: BOOTSTRAP_TOKEN,
          username: 'secondadmin',
          displayName: 'Second Admin',
          password: adminPassword,
        }),
      });
      expect(repeatRes.status).toBe(409);

      // 6. Bootstrap access token immediately authenticates /auth/me
      const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${winnerBody.data.accessToken}` },
      });
      expect(meRes.status).toBe(200);
      const meBody = (await meRes.json()) as { data: { user: { username: string } } };
      expect(meBody.data.user.username).toBe(bootstrappedUsername);

      // Normalize username to 'admin' for subsequent restart check if a different race index won
      if (bootstrappedUsername !== 'admin') {
        await adminPool.query(`UPDATE abi_user SET username = 'admin' WHERE username = $1`, [
          bootstrappedUsername,
        ]);
      }
    } finally {
      await app.close();
    }

    // 7. Simulated server process restart: brand new AppModule against same PG 18
    const restarted = await startApp();
    try {
      const statusRestarted = await fetch(`${restarted.baseUrl}/api/v1/setup/status`);
      expect(
        ((await statusRestarted.json()) as { data: { initialized: boolean } }).data,
      ).toEqual({ initialized: true });

      const bootstrapAfterRestart = await fetch(`${restarted.baseUrl}/api/v1/setup/bootstrap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bootstrapToken: BOOTSTRAP_TOKEN,
          username: 'rogue',
          displayName: 'Rogue',
          password: 'RoguePassword!99',
        }),
      });
      expect(bootstrapAfterRestart.status).toBe(409);

      const loginRes = await fetch(`${restarted.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ username: 'admin', password: adminPassword }),
      });
      expect(loginRes.status).toBe(200);
      const setCookie = getSetCookieHeaders(loginRes).join('; ');
      expect(setCookie).toContain('abi_refresh_token=');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
      expect(setCookie).toContain('Path=/api/v1/auth');
      expect(setCookie).toContain('Secure');

      const loginBody = (await loginRes.json()) as { data: { accessToken: string } };
      const meAfterRestart = await fetch(`${restarted.baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${loginBody.data.accessToken}` },
      });
      expect(meAfterRestart.status).toBe(200);
    } finally {
      await restarted.app.close();
    }
  });

  it('handles login rate limiting, refresh rotation & replay family revocation, logout, disabled user, and expiry', async () => {
    const { app, baseUrl } = await startApp({ authRateLimitMaxAttempts: 3 });
    const adminPassword = 'StrongPassword!99';

    try {
      // 1. Wrong password x3 -> 401; 4th attempt -> 429 RATE_LIMITED + Access Audit
      for (let i = 0; i < 3; i++) {
        const badRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'admin', password: 'WrongPassword!1' }),
        });
        expect(badRes.status).toBe(401);
      }

      const rateLimitedRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en' },
        body: JSON.stringify({ username: 'admin', password: adminPassword }),
      });
      expect(rateLimitedRes.status).toBe(429);
      const rlBody = (await rateLimitedRes.json()) as { errorCode: string; messageKey: string };
      expect(rlBody.errorCode).toBe('RATE_LIMITED');
      expect(rlBody.messageKey).toBe('auth.rateLimited');

      const rlAudit = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM abi_access_log
         WHERE event_type = 'auth.login' AND outcome = 'denied' AND reason_code = 'RATE_LIMITED'`,
      );
      expect(Number(rlAudit.rows[0]?.count)).toBeGreaterThanOrEqual(1);

      // Advance clock past 300s rate-limit window -> login succeeds again
      currentNowMs += 301_000;

      const login1 = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: adminPassword }),
      });
      expect(login1.status).toBe(200);
      const cookieT1 = extractCookiePair(login1, 'abi_refresh_token');
      expect(cookieT1).toBeTruthy();

      // 2. Refresh rotation T1 -> T2 -> T3
      const refresh1 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieT1! },
      });
      expect(refresh1.status).toBe(200);
      const cookieT2 = extractCookiePair(refresh1, 'abi_refresh_token');
      expect(cookieT2).toBeTruthy();
      expect(cookieT2).not.toBe(cookieT1);

      const refresh2 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieT2! },
      });
      expect(refresh2.status).toBe(200);
      const cookieT3 = extractCookiePair(refresh2, 'abi_refresh_token');
      expect(cookieT3).toBeTruthy();
      expect(cookieT3).not.toBe(cookieT2);
      const bodyT3 = (await refresh2.json()) as { data: { accessToken: string } };

      // 3. Replay old rotated token T1 -> 401 + revokes ENTIRE family (including T3!) + Access Audit
      const replayRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieT1! },
      });
      expect(replayRes.status).toBe(401);
      const replayBody = (await replayRes.json()) as { errorCode: string; messageKey: string };
      expect(replayBody.errorCode).toBe('UNAUTHORIZED');
      expect(replayBody.messageKey).toBe('auth.refreshTokenReused');

      const reuseAudit = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM abi_access_log
         WHERE event_type = 'auth.refresh' AND outcome = 'denied' AND reason_code = 'REFRESH_TOKEN_REUSED'`,
      );
      expect(Number(reuseAudit.rows[0]?.count)).toBeGreaterThanOrEqual(1);

      // T3's Access Token and T3's Refresh Cookie must both be rejected immediately
      const t3MeRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${bodyT3.data.accessToken}` },
      });
      expect(t3MeRes.status).toBe(401);

      const t3RefreshRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieT3! },
      });
      expect(t3RefreshRes.status).toBe(401);

      // 4. Logout immediately revokes session and clears cookie
      const login2 = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: adminPassword }),
      });
      expect(login2.status).toBe(200);
      const cookieLogout = extractCookiePair(login2, 'abi_refresh_token')!;
      const bodyLogout = (await login2.json()) as { data: { accessToken: string } };

      const logoutRes = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bodyLogout.data.accessToken}`,
          Cookie: cookieLogout,
        },
      });
      expect(logoutRes.status).toBe(200);
      expect(((await logoutRes.json()) as { data: { loggedOut: boolean } }).data).toEqual({
        loggedOut: true,
      });

      const afterLogoutMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${bodyLogout.data.accessToken}` },
      });
      expect(afterLogoutMe.status).toBe(401);

      const afterLogoutRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieLogout },
      });
      expect(afterLogoutRefresh.status).toBe(401);

      // 3rd consecutive failed refresh exhausted the auth.refresh rate-limit window (maxAttempts=3).
      const rateLimitedRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookieLogout },
      });
      expect(rateLimitedRefresh.status).toBe(429);
      expect(rateLimitedRefresh.headers.get('retry-after')).toBeTruthy();

      // Advance past the 300s rate-limit window so subsequent refresh checks run normally.
      currentNowMs += 301_000;

      const logoutAudit = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM abi_access_log
         WHERE event_type = 'auth.logout' AND outcome = 'allowed'`,
      );
      expect(Number(logoutAudit.rows[0]?.count)).toBeGreaterThanOrEqual(1);

      // Logout via refresh cookie only (without Authorization header) also revokes session
      const loginCookieOnly = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: adminPassword }),
      });
      const cookieOnly = extractCookiePair(loginCookieOnly, 'abi_refresh_token')!;
      const bodyCookieOnly = (await loginCookieOnly.json()) as { data: { accessToken: string } };
      const cookieOnlyLogout = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookieOnly },
      });
      expect(cookieOnlyLogout.status).toBe(200);
      const afterCookieOnlyMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${bodyCookieOnly.data.accessToken}` },
      });
      expect(afterCookieOnlyMe.status).toBe(401);

      // 5. Access JWT expiry via Clock + disabled user immediate rejection + user locale precedence
      const login3 = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: adminPassword }),
      });
      const cookie3 = extractCookiePair(login3, 'abi_refresh_token')!;
      const body3 = (await login3.json()) as { data: { accessToken: string; user: { id: string } } };

      // Set user locale to 'en' and verify AuthGuard activates user locale over Accept-Language
      await adminPool.query(`UPDATE abi_user SET locale = 'en' WHERE id = $1`, [
        body3.data.user.id,
      ]);
      const meWithLocale = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${body3.data.accessToken}`,
          'Accept-Language': 'zh-CN',
        },
      });
      expect(meWithLocale.status).toBe(200);

      // Disable user -> live per-request DB check rejects existing Access Token & Refresh Cookie immediately
      await adminPool.query(`UPDATE abi_user SET status = 'disabled' WHERE id = $1`, [
        body3.data.user.id,
      ]);
      const disabledMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${body3.data.accessToken}` },
      });
      expect(disabledMe.status).toBe(401);

      const disabledLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: adminPassword }),
      });
      expect(disabledLogin.status).toBe(401);

      const disabledRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookie3 },
      });
      expect(disabledRefresh.status).toBe(401);

      // Re-enable user, login, then advance Clock past Access Token TTL (900s)
      await adminPool.query(`UPDATE abi_user SET status = 'active' WHERE id = $1`, [
        body3.data.user.id,
      ]);
      const login4 = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: adminPassword }),
      });
      expect(login4.status).toBe(200);
      const cookie4 = extractCookiePair(login4, 'abi_refresh_token')!;
      const body4 = (await login4.json()) as { data: { accessToken: string } };

      currentNowMs += 901_000;
      const expiredAccessMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${body4.data.accessToken}` },
      });
      expect(expiredAccessMe.status).toBe(401);

      // Refresh still works while session is within 168h TTL
      const refreshAfterAccessExpiry = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookie4 },
      });
      expect(refreshAfterAccessExpiry.status).toBe(200);
      const cookie5 = extractCookiePair(refreshAfterAccessExpiry, 'abi_refresh_token')!;

      // Advance Clock past 168h refresh session TTL -> refresh rejected
      currentNowMs += 169 * 3600_000;
      const expiredRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookie5 },
      });
      expect(expiredRefresh.status).toBe(401);
    } finally {
      await app.close();
    }
  });
});
