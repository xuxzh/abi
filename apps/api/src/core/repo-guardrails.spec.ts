import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const API_SRC_CORE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(API_SRC_CORE, '../../../..');

function collectPackageJsonPaths(): string[] {
  const paths = [resolve(REPO_ROOT, 'package.json')];
  for (const group of ['packages', 'apps']) {
    const dir = resolve(REPO_ROOT, group);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = resolve(dir, entry.name, 'package.json');
      if (existsSync(pkgPath)) paths.push(pkgPath);
    }
  }
  return paths;
}

describe('repo guardrails', () => {
  it('never declares dmdb in any workspace package.json', () => {
    const depFields = [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ] as const;

    const violations: string[] = [];
    for (const pkgPath of collectPackageJsonPaths()) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
      for (const field of depFields) {
        const deps = pkg[field];
        if (deps && typeof deps === 'object' && 'dmdb' in deps) {
          violations.push(`${pkgPath.replace(`${REPO_ROOT}/`, '')}:${field}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('keeps concrete ABI file paths in docs/migration.md aligned with disk', () => {
    const migrationDoc = readFileSync(resolve(REPO_ROOT, 'docs/migration.md'), 'utf8');
    const lines = migrationDoc.split(/\r?\n/);

    let inLedgerTable = false;
    const missing: string[] = [];
    const checkedPrefixes = ['apps/', 'packages/', 'deploy/', 'scripts/', 'patches/', 'docs/', '.github/'];

    for (const line of lines) {
      if (line.startsWith('## 逐项迁移记录')) {
        inLedgerTable = true;
        continue;
      }
      if (inLedgerTable && line.startsWith('## ')) {
        break;
      }
      if (!inLedgerTable || !line.startsWith('|')) continue;

      const columns = line.split('|').map((col) => col.trim());
      // Column 0 is empty before leading pipe; column 4 is "ABI 落点与变更标识".
      const abiTargetCol = columns[4];
      if (!abiTargetCol || abiTargetCol === 'ABI 落点与变更标识' || abiTargetCol.startsWith('---')) {
        continue;
      }

      for (const match of abiTargetCol.matchAll(/`([^`]+)`/g)) {
        const raw = match[1]?.trim();
        if (!raw) continue;
        if (raw.includes('{') || raw.includes('}') || raw.includes('*')) continue;
        const isRootFile = ['package.json', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'eslint.config.mjs', 'AGENTS.md', 'CODING_STANDARDS.md', 'docker-compose.yml', 'docker-compose.dev.yml', 'Dockerfile.api', 'Dockerfile.web'].includes(raw);
        const hasCheckedPrefix = checkedPrefixes.some((prefix) => raw.startsWith(prefix));
        if (!isRootFile && !hasCheckedPrefix) continue;

        const targetPath = resolve(REPO_ROOT, raw);
        if (!existsSync(targetPath)) {
          missing.push(raw);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it('prevents new "当前账号" copy in i18n resources (use "当前用户" per GLOSSARY.md)', () => {
    const allowedLegacyKeys = new Set([
      "packages/shared/src/i18n.ts:'task.modelUnavailable'",
      'apps/web/src/i18n/resources.ts:forbiddenDescription',
      'apps/web/src/i18n/resources.ts:forbiddenBanner',
      'apps/web/src/i18n/resources.ts:subtitle',
      'apps/web/src/i18n/resources.ts:sessionsCardDescription',
      'apps/web/src/i18n/resources.ts:systemReadOnlyNotice',
      'apps/web/src/i18n/resources.ts:useOnlyNotice',
      'apps/web/src/i18n/resources.ts:grantsReadOnlyDescription',
      'apps/web/src/i18n/resources.ts:missingDataSourceUseNotice',
      'apps/web/src/i18n/resources.ts:recentChatsPageDescription',
    ]);

    const violations: string[] = [];
    for (const relPath of [
      'packages/shared/src/i18n.ts',
      'apps/web/src/i18n/resources.ts',
    ]) {
      const content = readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
      for (const line of content.split(/\r?\n/)) {
        if (!line.includes('当前账号')) continue;
        const key = line.trim().split(':')[0]?.trim() ?? '';
        const id = `${relPath}:${key}`;
        if (!allowedLegacyKeys.has(id)) {
          violations.push(`${id} -> ${line.trim()}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
