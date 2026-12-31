import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = resolve(ROOT, '.env.development');
const DEV_COMPOSE = resolve(ROOT, 'docker-compose.dev.yml');

const DEFAULT_DB_URL = 'postgresql://abi_dev:abi_dev_local_password@127.0.0.1:55400/abi_dev';
const DEFAULT_DEMO_ENV = {
  DEMO_DB_HOST: '127.0.0.1',
  DEMO_DB_PORT: '55400',
  DEMO_DB_NAME: 'abi_demo',
  DEMO_OWNER_USER: 'abi_demo_owner',
  DEMO_OWNER_PASSWORD: 'abi_demo_owner_local_only',
  DEMO_RO_USER: 'abi_demo_ro',
  DEMO_RO_PASSWORD: 'abi_demo_ro_local_only',
};

function ensureDevEnv() {
  if (!existsSync(ENV_FILE)) {
    const content = [
      `NODE_ENV=development`,
      `PORT=3400`,
      `HOST=127.0.0.1`,
      `PLATFORM_DB_URL=${DEFAULT_DB_URL}`,
      `DEMO_DB_HOST=${DEFAULT_DEMO_ENV.DEMO_DB_HOST}`,
      `DEMO_DB_PORT=${DEFAULT_DEMO_ENV.DEMO_DB_PORT}`,
      `DEMO_DB_NAME=${DEFAULT_DEMO_ENV.DEMO_DB_NAME}`,
      `DEMO_OWNER_USER=${DEFAULT_DEMO_ENV.DEMO_OWNER_USER}`,
      `DEMO_OWNER_PASSWORD=${DEFAULT_DEMO_ENV.DEMO_OWNER_PASSWORD}`,
      `DEMO_RO_USER=${DEFAULT_DEMO_ENV.DEMO_RO_USER}`,
      `DEMO_RO_PASSWORD=${DEFAULT_DEMO_ENV.DEMO_RO_PASSWORD}`,
      `JWT_SECRET=${randomBytes(32).toString('hex')}`,
      `DATA_SOURCE_SECRET_KEY=${randomBytes(32).toString('base64')}`,
      `MODEL_SECRET_KEY=${randomBytes(32).toString('base64')}`,
      `BOOTSTRAP_ADMIN_TOKEN=${randomBytes(32).toString('hex')}`,
      `STORAGE_PATH=${resolve(ROOT, 'storage')}`,
      '',
    ].join('\n');
    writeFileSync(ENV_FILE, content, { mode: 0o600 });
    process.stdout.write('[dev] created local .env.development with generated secrets\n');
  }

  const parsed = {};
  const rawContent = readFileSync(ENV_FILE, 'utf8');
  for (const line of rawContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    parsed[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  if (!parsed.MODEL_SECRET_KEY) {
    const generated = randomBytes(32).toString('base64');
    const suffix = rawContent.endsWith('\n') ? '' : '\n';
    writeFileSync(ENV_FILE, `${rawContent}${suffix}MODEL_SECRET_KEY=${generated}\n`, {
      mode: 0o600,
    });
    parsed.MODEL_SECRET_KEY = generated;
    process.stdout.write('[dev] added missing MODEL_SECRET_KEY to local .env.development\n');
  }
  return parsed;
}

function runSync(cmd, args, env = process.env) {
  const result = spawnSync(cmd, args, { cwd: ROOT, env, stdio: 'inherit' });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function main() {
  const devEnv = ensureDevEnv();
  const childEnv = { ...DEFAULT_DEMO_ENV, ...process.env, ...devEnv };

  process.stdout.write('[dev] starting isolated PostgreSQL 18 (abi-dev)...\n');
  runSync('docker', ['compose', '-f', DEV_COMPOSE, 'up', '-d', '--wait', 'postgres'], childEnv);

  process.stdout.write('[dev] ensuring isolated Demo Source DB & dual roles (idempotent)...\n');
  runSync(
    'docker',
    ['compose', '-f', DEV_COMPOSE, 'exec', '-T', 'postgres', 'bash', '/docker-entrypoint-initdb.d/02-init-demo-db.sh'],
    childEnv,
  );

  process.stdout.write('[dev] building @abi/shared...\n');
  runSync('pnpm', ['--filter', '@abi/shared', 'build'], childEnv);

  process.stdout.write('[dev] applying database migrations...\n');
  runSync('pnpm', ['--filter', '@abi/api', 'db:migrate'], childEnv);

  const detached = process.platform !== 'win32';
  const children = [
    spawn('pnpm', ['--filter', '@abi/shared', 'dev'], {
      cwd: ROOT,
      env: childEnv,
      stdio: 'inherit',
      detached,
    }),
    spawn('pnpm', ['--filter', '@abi/api', 'dev'], {
      cwd: ROOT,
      env: childEnv,
      stdio: 'inherit',
      detached,
    }),
    spawn('pnpm', ['--filter', '@abi/web', 'dev'], {
      cwd: ROOT,
      env: { ...childEnv, VITE_API_PROXY_TARGET: `http://127.0.0.1:${devEnv.PORT ?? '3400'}` },
      stdio: 'inherit',
      detached,
    }),
  ];

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) continue;
      try {
        if (detached) {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch {
        // Child group may have already exited.
      }
    }
    // Longer than the API's 10s graceful shutdown budget.
    setTimeout(() => process.exit(process.exitCode ?? 0), 15_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  for (const child of children) {
    child.on('exit', (code) => {
      if (!shuttingDown && code !== 0) {
        process.stderr.write(`[dev] child process exited with code ${code}\n`);
        shutdown('SIGTERM');
        process.exitCode = code ?? 1;
      }
    });
  }
}

main();
