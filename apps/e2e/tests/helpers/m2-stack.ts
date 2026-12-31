import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { startManagedM1Stack, type ManagedM1Stack } from './m1-stack.js';

export interface EphemeralBusinessPg {
  readonly containerName: string;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  execSql(sql: string): void;
  stop(): void;
}

export interface ManagedM2Stack extends ManagedM1Stack {
  readonly businessPg: EphemeralBusinessPg;
}

function waitMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function removeContainer(containerName: string): void {
  spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
}

function resolvePublishedPort(containerName: string): number {
  const res = spawnSync('docker', ['port', containerName, '5432/tcp'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0) {
    throw new Error(`Failed to resolve published port for ${containerName}: ${res.stderr.trim()}`);
  }
  const match = res.stdout.trim().match(/:(\d+)$/m);
  if (!match) {
    throw new Error(`Unexpected docker port output: ${res.stdout.trim()}`);
  }
  return Number(match[1]);
}

function startEphemeralBusinessPg(): EphemeralBusinessPg {
  const containerName = `abi-e2e-biz-pg-${process.pid}-${randomBytes(4).toString('hex')}`;
  const database = 'biz_orders_e2e';
  const user = 'biz_e2e_user';
  const password = `Biz!${randomBytes(10).toString('hex')}9`;

  const run = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--name',
      containerName,
      '-e',
      `POSTGRES_DB=${database}`,
      '-e',
      `POSTGRES_USER=${user}`,
      '-e',
      `POSTGRES_PASSWORD=${password}`,
      '-p',
      '127.0.0.1::5432',
      'postgres:18',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (run.status !== 0) {
    throw new Error(`Failed to start external business postgres:18 container: ${run.stderr.trim()}`);
  }

  let cleaned = false;
  const stop = (): void => {
    if (cleaned) return;
    cleaned = true;
    removeContainer(containerName);
  };

  try {
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline) {
      const check = spawnSync(
        'docker',
        [
          'exec',
          '-e',
          `PGPASSWORD=${password}`,
          containerName,
          'psql',
          '-h',
          '127.0.0.1',
          '-U',
          user,
          '-d',
          database,
          '-v',
          'ON_ERROR_STOP=1',
          '-tAc',
          'SELECT 1',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      if (check.status === 0 && check.stdout.trim() === '1') {
        ready = true;
        break;
      }
      waitMs(300);
    }
    if (!ready) {
      throw new Error(`Timed out waiting for external business postgres:18 container ${containerName}`);
    }

    const port = resolvePublishedPort(containerName);

    const execSql = (sql: string): void => {
      const res = spawnSync(
        'docker',
        [
          'exec',
          '-i',
          '-e',
          `PGPASSWORD=${password}`,
          containerName,
          'psql',
          '-h',
          '127.0.0.1',
          '-U',
          user,
          '-d',
          database,
          '-v',
          'ON_ERROR_STOP=1',
        ],
        { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
      );
      if (res.status !== 0) {
        throw new Error(`External business PG SQL failed: ${res.stderr.trim()}`);
      }
    };

    return {
      containerName,
      host: '127.0.0.1',
      port,
      database,
      user,
      password,
      execSql,
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}

const DEMO_ENV_KEYS = [
  'DEMO_DB_HOST',
  'DEMO_DB_PORT',
  'DEMO_DB_NAME',
  'DEMO_OWNER_USER',
  'DEMO_OWNER_PASSWORD',
  'DEMO_RO_USER',
  'DEMO_RO_PASSWORD',
] as const;

export async function startManagedM2Stack(platformDbUrl: string): Promise<ManagedM2Stack> {
  const demoEnv: Record<string, string> = {};
  const missingDemoKeys: string[] = [];
  for (const key of DEMO_ENV_KEYS) {
    const val = process.env[key]?.trim();
    if (!val) {
      missingDemoKeys.push(key);
    } else {
      demoEnv[key] = val;
    }
  }
  if (missingDemoKeys.length > 0) {
    throw new Error(
      `Missing Demo Source environment variables (${missingDemoKeys.join(', ')}). Run via scripts/with-ephemeral-pg.mjs.`,
    );
  }

  const businessPg = startEphemeralBusinessPg();
  const onSignal = () => {
    businessPg.stop();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let baseStack: ManagedM1Stack;
  try {
    baseStack = await startManagedM1Stack(platformDbUrl, demoEnv);
  } catch (error) {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    businessPg.stop();
    throw error;
  }

  return {
    ...baseStack,
    businessPg,
    async stop(): Promise<void> {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      try {
        await baseStack.stop();
      } finally {
        businessPg.stop();
      }
    },
  };
}
