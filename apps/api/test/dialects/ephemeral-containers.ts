import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export interface EphemeralPostgresHandle {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  stop(): void;
}

export interface EphemeralMysqlHandle {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly rootPassword: string;
  readonly user: string;
  readonly password: string;
  stop(): void;
}

function waitMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function resolvePort(containerName: string, containerPort: string): number {
  const res = spawnSync('docker', ['port', containerName, containerPort], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0) {
    throw new Error(`docker port failed for ${containerName}: ${res.stderr.trim()}`);
  }
  const match = res.stdout.trim().match(/:(\d+)$/m);
  if (!match) {
    throw new Error(`Unexpected docker port output: ${res.stdout.trim()}`);
  }
  return Number(match[1]);
}

function removeContainer(containerName: string): void {
  spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
}

export function startEphemeralPostgres18(): EphemeralPostgresHandle {
  const name = `abi-m2-biz-pg-${process.pid}-${randomBytes(4).toString('hex')}`;
  const database = 'biz_pg';
  const user = 'biz_admin';
  const password = randomBytes(16).toString('hex');

  const run = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--name',
      name,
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
    throw new Error(`Failed to start postgres:18 container: ${run.stderr.trim()}`);
  }

  try {
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline) {
      const check = spawnSync(
        'docker',
        ['exec', '-e', `PGPASSWORD=${password}`, name, 'psql', '-h', '127.0.0.1', '-U', user, '-d', database, '-tAc', 'SELECT 1'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      if (check.status === 0 && check.stdout.trim() === '1') {
        ready = true;
        break;
      }
      waitMs(300);
    }
    if (!ready) {
      throw new Error(`Timed out waiting for postgres:18 container ${name}`);
    }
    const port = resolvePort(name, '5432/tcp');
    return {
      host: '127.0.0.1',
      port,
      database,
      user,
      password,
      stop: () => removeContainer(name),
    };
  } catch (error) {
    removeContainer(name);
    throw error;
  }
}

export function startEphemeralMysql8(): EphemeralMysqlHandle {
  const name = `abi-m2-biz-mysql-${process.pid}-${randomBytes(4).toString('hex')}`;
  const database = 'biz_mysql';
  const rootPassword = randomBytes(16).toString('hex');
  const user = 'biz_app';
  const password = randomBytes(16).toString('hex');

  const run = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--name',
      name,
      '-e',
      `MYSQL_ROOT_PASSWORD=${rootPassword}`,
      '-e',
      `MYSQL_DATABASE=${database}`,
      '-e',
      `MYSQL_USER=${user}`,
      '-e',
      `MYSQL_PASSWORD=${password}`,
      '-p',
      '127.0.0.1::3306',
      'mysql:8.4',
      '--log-bin-trust-function-creators=1',
      '--local-infile=0',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (run.status !== 0) {
    throw new Error(`Failed to start mysql:8.4 container: ${run.stderr.trim()}`);
  }

  try {
    const deadline = Date.now() + 90_000;
    let ready = false;
    while (Date.now() < deadline) {
      const check = spawnSync(
        'docker',
        [
          'exec',
          '-e',
          `MYSQL_PWD=${password}`,
          name,
          'mysql',
          '-h',
          '127.0.0.1',
          `-u${user}`,
          database,
          '-Nse',
          'SELECT 1',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      if (check.status === 0 && check.stdout.trim() === '1') {
        ready = true;
        break;
      }
      waitMs(500);
    }
    if (!ready) {
      throw new Error(`Timed out waiting for mysql:8.4 container ${name}`);
    }
    const port = resolvePort(name, '3306/tcp');
    return {
      host: '127.0.0.1',
      port,
      database,
      rootPassword,
      user,
      password,
      stop: () => removeContainer(name),
    };
  } catch (error) {
    removeContainer(name);
    throw error;
  }
}
