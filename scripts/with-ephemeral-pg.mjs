#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const HARDEN_SCRIPT = resolve(REPO_ROOT, 'deploy/postgres/01-harden-app-role.sh');
const DEMO_INIT_SCRIPT = resolve(REPO_ROOT, 'deploy/postgres/02-init-demo-db.sh');

const sepIndex = process.argv.indexOf('--');
const commandArgs = sepIndex >= 0 ? process.argv.slice(sepIndex + 1) : [];

if (commandArgs.length === 0) {
  console.error('Usage: node scripts/with-ephemeral-pg.mjs -- <command> [args...]');
  process.exit(1);
}

const [cmd, ...args] = commandArgs;
const containerName = `abi-ephemeral-pg-${process.pid}-${randomBytes(4).toString('hex')}`;
const superPassword = randomBytes(16).toString('hex');
const appPassword = randomBytes(16).toString('hex');
const appUser = 'abi_app';
const appDb = 'abi_test';
const demoDb = 'abi_demo';
const demoOwnerUser = 'abi_demo_owner';
const demoOwnerPassword = randomBytes(16).toString('hex');
const demoRoUser = 'abi_demo_ro';
const demoRoPassword = randomBytes(16).toString('hex');

let containerStarted = false;
let cleanedUp = false;

function cleanup() {
  if (cleanedUp || !containerStarted) return;
  cleanedUp = true;
  spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
}

function waitForHardenedRole(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const appCheck = spawnSync(
      'docker',
      [
        'exec',
        '-e',
        `PGPASSWORD=${appPassword}`,
        containerName,
        'psql',
        '-h',
        '127.0.0.1',
        '-U',
        appUser,
        '-d',
        appDb,
        '-v',
        'ON_ERROR_STOP=1',
        '-tAc',
        'SELECT 1',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const demoCheck =
      appCheck.status === 0 && appCheck.stdout.trim() === '1'
        ? spawnSync(
            'docker',
            [
              'exec',
              '-e',
              `PGPASSWORD=${demoRoPassword}`,
              containerName,
              'psql',
              '-h',
              '127.0.0.1',
              '-U',
              demoRoUser,
              '-d',
              demoDb,
              '-v',
              'ON_ERROR_STOP=1',
              '-tAc',
              'SELECT 1',
            ],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          )
        : null;
    if (demoCheck && demoCheck.status === 0 && demoCheck.stdout.trim() === '1') {
      return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  throw new Error(`Timed out waiting for hardened PostgreSQL 18 container ${containerName}`);
}

function resolvePublishedPort() {
  const portResult = spawnSync('docker', ['port', containerName, '5432/tcp'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (portResult.status !== 0) {
    throw new Error(`Failed to resolve published port for ${containerName}: ${portResult.stderr.trim()}`);
  }
  const match = portResult.stdout.trim().match(/:(\d+)$/m);
  if (!match) {
    throw new Error(`Unexpected docker port output: ${portResult.stdout.trim()}`);
  }
  return match[1];
}

function buildChildEnv(dbUrl, port) {
  const env = { ...process.env };
  delete env.POSTGRES_HOST;
  delete env.POSTGRES_PORT;
  delete env.POSTGRES_DB;
  delete env.POSTGRES_USER;
  delete env.POSTGRES_PASSWORD;
  delete env.POSTGRES_PASSWORD_FILE;
  delete env.PLATFORM_DB_URL;
  delete env.PLATFORM_DB_URL_FILE;
  delete env.DEMO_OWNER_PASSWORD_FILE;
  delete env.DEMO_RO_PASSWORD_FILE;
  env.ABI_TEST_DB_URL = dbUrl;
  env.ABI_E2E_DB_URL = dbUrl;
  env.DEMO_DB_HOST = '127.0.0.1';
  env.DEMO_DB_PORT = String(port);
  env.DEMO_DB_NAME = demoDb;
  env.DEMO_OWNER_USER = demoOwnerUser;
  env.DEMO_OWNER_PASSWORD = demoOwnerPassword;
  env.DEMO_RO_USER = demoRoUser;
  env.DEMO_RO_PASSWORD = demoRoPassword;
  return env;
}

const onSignal = (signal) => {
  cleanup();
  process.exit(signal === 'SIGINT' ? 130 : 143);
};
process.once('SIGINT', () => onSignal('SIGINT'));
process.once('SIGTERM', () => onSignal('SIGTERM'));

let exitCode = 1;
try {
  const runResult = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--name',
      containerName,
      '-e',
      `POSTGRES_DB=${appDb}`,
      '-e',
      'POSTGRES_USER=postgres',
      '-e',
      `POSTGRES_PASSWORD=${superPassword}`,
      '-e',
      `ABI_APP_USER=${appUser}`,
      '-e',
      `ABI_APP_DB=${appDb}`,
      '-e',
      `ABI_APP_PASSWORD=${appPassword}`,
      '-e',
      `ABI_DEMO_DB=${demoDb}`,
      '-e',
      `ABI_DEMO_OWNER_USER=${demoOwnerUser}`,
      '-e',
      `ABI_DEMO_OWNER_PASSWORD=${demoOwnerPassword}`,
      '-e',
      `ABI_DEMO_RO_USER=${demoRoUser}`,
      '-e',
      `ABI_DEMO_RO_PASSWORD=${demoRoPassword}`,
      '-v',
      `${HARDEN_SCRIPT}:/docker-entrypoint-initdb.d/01-harden-app-role.sh:ro`,
      '-v',
      `${DEMO_INIT_SCRIPT}:/docker-entrypoint-initdb.d/02-init-demo-db.sh:ro`,
      '-p',
      '127.0.0.1::5432',
      'postgres:18',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (runResult.status !== 0) {
    throw new Error(`Failed to start ephemeral postgres:18 container: ${runResult.stderr.trim()}`);
  }
  containerStarted = true;

  waitForHardenedRole();
  const port = resolvePublishedPort();
  const dbUrl = `postgresql://${appUser}:${appPassword}@127.0.0.1:${port}/${appDb}`;

  exitCode = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, {
      cwd: REPO_ROOT,
      env: buildChildEnv(dbUrl, port),
      stdio: 'inherit',
    });
    child.on('error', rejectPromise);
    child.on('exit', (code, signal) => {
      if (signal) {
        resolvePromise(signal === 'SIGINT' ? 130 : 143);
      } else {
        resolvePromise(code ?? 1);
      }
    });
  });
} finally {
  cleanup();
}

process.exit(exitCode);
