import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPERS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HELPERS_DIR, '../../../..');
const API_ROOT = resolve(REPO_ROOT, 'apps/api');
const API_MAIN = resolve(API_ROOT, 'dist/main.js');
const API_MIGRATE_CLI = resolve(API_ROOT, 'dist/core/database/migrate-cli.js');
const WEB_DIST = resolve(REPO_ROOT, 'apps/web/dist');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function getFreePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createNetServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null;
      server.close((err) => {
        if (err) reject(err);
        else if (!addr) reject(new Error('Failed to allocate free port'));
        else resolvePromise(addr.port);
      });
    });
    server.on('error', reject);
  });
}

function buildSanitizedChildEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  // Prevent ambient discrete POSTGRES_* variables from shadowing PLATFORM_DB_URL.
  delete env.POSTGRES_HOST;
  delete env.POSTGRES_PORT;
  delete env.POSTGRES_DB;
  delete env.POSTGRES_USER;
  delete env.POSTGRES_PASSWORD;
  delete env.POSTGRES_PASSWORD_FILE;
  delete env.PLATFORM_DB_URL_FILE;
  delete env.JWT_SECRET_FILE;
  delete env.DATA_SOURCE_SECRET_KEY_FILE;
  delete env.BOOTSTRAP_ADMIN_TOKEN_FILE;
  delete env.DEMO_OWNER_PASSWORD_FILE;
  delete env.DEMO_RO_PASSWORD_FILE;
  return env;
}

function runCommand(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        reject(new Error(`Command ${args.join(' ')} exited with code ${code}: ${stderr.trim()}`));
      }
    });
  });
}

async function waitForHealth(apiPort: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const url = `http://127.0.0.1:${apiPort}/health`;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status === 200) {
        const body = (await response.json()) as { status?: string; checks?: { database?: { majorVersion?: number } } };
        if (body.status === 'ok' && body.checks?.database?.majorVersion === 18) {
          return;
        }
      }
    } catch {
      // Retry until API starts accepting connections.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for API health check at ${url}`);
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolvePromise) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolvePromise();
    });
    child.kill('SIGTERM');
  });
}

function proxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  apiPort: number,
): void {
  const proxyReq = httpRequest(
    {
      hostname: '127.0.0.1',
      port: apiPort,
      path: req.url ?? '/',
      method: req.method,
      headers: {
        ...req.headers,
        host: `127.0.0.1:${apiPort}`,
      },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );
  const onClientClose = () => {
    if (!res.writableEnded) {
      proxyReq.destroy();
    }
  };
  res.on('close', onClientClose);
  proxyReq.on('close', () => {
    res.off('close', onClientClose);
  });
  proxyReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    }
    if (!res.writableEnded) {
      res.end(JSON.stringify({ success: false, errorCode: 'SERVICE_UNAVAILABLE', message: 'Upstream unavailable' }));
    }
  });
  req.pipe(proxyReq);
}

function serveStaticSpa(req: IncomingMessage, res: ServerResponse): void {
  const rawPath = (req.url ?? '/').split('?')[0] ?? '/';
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const candidate = resolve(WEB_DIST, `.${decodedPath}`);
  if (!candidate.startsWith(WEB_DIST)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  let filePath = candidate;
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(WEB_DIST, 'index.html');
  }
  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': contentType });
  res.end(readFileSync(filePath));
}

export interface ManagedM1Stack {
  readonly baseUrl: string;
  readonly apiPort: number;
  readonly bootstrapToken: string;
  restartApi(): Promise<void>;
  stop(): Promise<void>;
}

export async function startManagedM1Stack(
  dbUrl: string,
  extraEnv: Record<string, string> = {},
): Promise<ManagedM1Stack> {
  if (!existsSync(API_MAIN) || !existsSync(API_MIGRATE_CLI)) {
    throw new Error('Built API artifacts missing in apps/api/dist. Run `pnpm build` first.');
  }
  if (!existsSync(join(WEB_DIST, 'index.html'))) {
    throw new Error('Built Web artifacts missing in apps/web/dist. Run `pnpm build` first.');
  }

  const apiPort = await getFreePort();
  const webPort = await getFreePort();
  const bootstrapToken = randomBytes(24).toString('hex');
  const jwtSecret = randomBytes(32).toString('hex');
  const dataSourceSecretKey = randomBytes(32).toString('base64');

  // Note: NODE_ENV=test allows connecting to 127.0.0.1 PG 18 (production requires hostname 'postgres')
  // and disables the background audit retention interval timer during E2E runs.
  const apiEnv = buildSanitizedChildEnv({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: String(apiPort),
    PLATFORM_DB_URL: dbUrl,
    PLATFORM_DB_POOL_MAX: '8',
    JWT_SECRET: jwtSecret,
    DATA_SOURCE_SECRET_KEY: dataSourceSecretKey,
    BOOTSTRAP_ADMIN_TOKEN: bootstrapToken,
    ACCESS_TOKEN_TTL_SECONDS: '900',
    AUTH_RATE_LIMIT_ENABLED: 'true',
    AUTH_RATE_LIMIT_WINDOW_SECONDS: '300',
    AUTH_RATE_LIMIT_MAX_ATTEMPTS: '15',
    ...extraEnv,
  });

  await runCommand(process.execPath, [API_MIGRATE_CLI, 'apply'], API_ROOT, apiEnv);

  let apiProcess: ChildProcess | null = null;
  let apiStderr = '';

  const startApi = async (): Promise<void> => {
    apiStderr = '';
    const child = spawn(process.execPath, [API_MAIN], {
      cwd: API_ROOT,
      env: apiEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', (chunk: Buffer) => {
      apiStderr += chunk.toString('utf8');
    });
    apiProcess = child;
    try {
      await waitForHealth(apiPort);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nAPI stderr:\n${apiStderr}`,
      );
    }
  };

  await startApi();

  const webServer: Server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (pathname === '/health' || pathname.startsWith('/api/')) {
      proxyRequest(req, res, apiPort);
      return;
    }
    serveStaticSpa(req, res);
  });

  await new Promise<void>((resolvePromise, reject) => {
    webServer.once('error', reject);
    webServer.listen(webPort, '127.0.0.1', () => resolvePromise());
  });

  return {
    baseUrl: `http://127.0.0.1:${webPort}`,
    apiPort,
    bootstrapToken,
    async restartApi(): Promise<void> {
      await stopChild(apiProcess);
      apiProcess = null;
      await startApi();
    },
    async stop(): Promise<void> {
      await stopChild(apiProcess);
      apiProcess = null;
      await new Promise<void>((resolvePromise) => {
        webServer.close(() => resolvePromise());
      });
    },
  };
}
