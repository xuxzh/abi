import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillCatalogService, SkillIntegrityError, SkillUnavailableError } from './skill-catalog.service.js';

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

const tempDirs: string[] = [];

function makeTempSkillsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'abi-skills-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SkillCatalogService', () => {
  it('loads the repository built-in structured-answer 1.0.0 manifest and verifies integrity', () => {
    const repoSkillsDir = resolve(process.cwd(), '../../skills');
    const catalog = new SkillCatalogService(repoSkillsDir);
    catalog.onModuleInit();

    const skills = catalog.listSkills();
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      id: 'structured-answer',
      version: '1.0.0',
    });
    // Default list returns metadata only, never file body.
    expect('body' in (skills[0] as Record<string, unknown>)).toBe(false);
    expect('content' in (skills[0] as Record<string, unknown>)).toBe(false);
  });

  it('prefers explicit skillId or /structured-answer over deterministic auto-selection', () => {
    const dir = makeTempSkillsDir();
    const skillBody = '# Structured\nBe structured.\n';
    mkdirSync(join(dir, 'structured-answer/1.0.0'), { recursive: true });
    writeFileSync(join(dir, 'structured-answer/1.0.0/SKILL.md'), skillBody, 'utf8');
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        skills: [
          {
            id: 'structured-answer',
            version: '1.0.0',
            description: 'Structured output',
            taskTypes: ['structured_answer', 'comparison'],
            entry: 'structured-answer/1.0.0/SKILL.md',
            sha256: sha256(skillBody),
          },
        ],
      }),
      'utf8',
    );

    const catalog = new SkillCatalogService(dir);
    catalog.onModuleInit();

    // Plain question does not auto-select.
    const plain = catalog.resolveSkillForAdmission({
      content: 'What is a KPI?',
      explicitSkillId: undefined,
    });
    expect(plain.pinned).toBeNull();
    expect(plain.effectiveContent).toBe('What is a KPI?');

    // Comparison question deterministically auto-selects.
    const auto = catalog.resolveSkillForAdmission({
      content: 'Please do a step by step comparison of option A and option B.',
      explicitSkillId: undefined,
    });
    expect(auto.pinned?.id).toBe('structured-answer');
    expect(auto.pinned?.selectionSource).toBe('auto_match');

    // Explicit null suppresses auto-selection.
    const suppressed = catalog.resolveSkillForAdmission({
      content: 'Please do a step by step comparison of option A and option B.',
      explicitSkillId: null,
    });
    expect(suppressed.pinned).toBeNull();

    // Slash command explicitly selects and strips prefix.
    const slash = catalog.resolveSkillForAdmission({
      content: '/structured-answer Explain OKR vs KPI',
      explicitSkillId: undefined,
    });
    expect(slash.pinned?.id).toBe('structured-answer');
    expect(slash.pinned?.version).toBe('1.0.0');
    expect(slash.pinned?.selectionSource).toBe('slash_command');
    expect(slash.effectiveContent).toBe('Explain OKR vs KPI');

    // Explicit parameter wins over slash command / auto.
    const param = catalog.resolveSkillForAdmission({
      content: 'Hello world',
      explicitSkillId: 'structured-answer',
    });
    expect(param.pinned?.id).toBe('structured-answer');
    expect(param.pinned?.selectionSource).toBe('explicit_param');
  });

  it('rejects missing, tampered, path-traversed, symlink-escaped, script, and privilege-escalating skills', () => {
    const dir = makeTempSkillsDir();
    const outsideDir = makeTempSkillsDir();
    writeFileSync(join(outsideDir, 'secret.md'), 'outside secret', 'utf8');

    const badBody = 'tampered content';
    mkdirSync(join(dir, 'bad-hash/1.0.0'), { recursive: true });
    writeFileSync(join(dir, 'bad-hash/1.0.0/SKILL.md'), badBody, 'utf8');

    mkdirSync(join(dir, 'script-skill/1.0.0'), { recursive: true });
    writeFileSync(join(dir, 'script-skill/1.0.0/run.sh'), 'echo hi', 'utf8');

    mkdirSync(join(dir, 'symlink-skill/1.0.0'), { recursive: true });
    symlinkSync(
      join(outsideDir, 'secret.md'),
      join(dir, 'symlink-skill/1.0.0/SKILL.md'),
    );

    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        skills: [
          {
            id: 'bad-hash',
            version: '1.0.0',
            description: 'Wrong hash',
            taskTypes: ['structured_answer'],
            entry: 'bad-hash/1.0.0/SKILL.md',
            sha256: '0'.repeat(64),
          },
          {
            id: 'script-skill',
            version: '1.0.0',
            description: 'Script entry',
            taskTypes: ['structured_answer'],
            entry: 'script-skill/1.0.0/run.sh',
            sha256: sha256('echo hi'),
          },
          {
            id: 'traversal-skill',
            version: '1.0.0',
            description: 'Traversal entry',
            taskTypes: ['structured_answer'],
            entry: '../outside/secret.md',
            sha256: sha256('outside secret'),
          },
          {
            id: 'symlink-skill',
            version: '1.0.0',
            description: 'Symlink escape',
            taskTypes: ['structured_answer'],
            entry: 'symlink-skill/1.0.0/SKILL.md',
            sha256: sha256('outside secret'),
          },
        ],
      }),
      'utf8',
    );

    const catalog = new SkillCatalogService(dir);
    catalog.onModuleInit();

    expect(catalog.listSkills()).toEqual([]);

    // Explicit requests for invalid skills fail clearly.
    expect(() =>
      catalog.resolveSkillForAdmission({ content: 'hi', explicitSkillId: 'bad-hash' }),
    ).toThrow(SkillIntegrityError);
    expect(() =>
      catalog.resolveSkillForAdmission({ content: 'hi', explicitSkillId: 'script-skill' }),
    ).toThrow(SkillUnavailableError);
    expect(() =>
      catalog.resolveSkillForAdmission({ content: 'hi', explicitSkillId: 'traversal-skill' }),
    ).toThrow(SkillUnavailableError);
    expect(() =>
      catalog.resolveSkillForAdmission({ content: 'hi', explicitSkillId: 'symlink-skill' }),
    ).toThrow(SkillUnavailableError);

    // Unselected plain chat still works!
    expect(
      catalog.resolveSkillForAdmission({ content: 'Normal question', explicitSkillId: undefined }),
    ).toEqual({ pinned: null, effectiveContent: 'Normal question' });
  });

  it('rejects manifest with permission escalation fields', () => {
    const dir = makeTempSkillsDir();
    const body = '# Skill\n';
    mkdirSync(join(dir, 'structured-answer/1.0.0'), { recursive: true });
    writeFileSync(join(dir, 'structured-answer/1.0.0/SKILL.md'), body, 'utf8');
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        skills: [
          {
            id: 'structured-answer',
            version: '1.0.0',
            description: 'Escalated',
            taskTypes: ['structured_answer'],
            entry: 'structured-answer/1.0.0/SKILL.md',
            sha256: sha256(body),
            permissions: ['sql.execute'],
          },
        ],
      }),
      'utf8',
    );

    const catalog = new SkillCatalogService(dir);
    catalog.onModuleInit();

    expect(catalog.listSkills()).toEqual([]);
    expect(() =>
      catalog.resolveSkillForAdmission({ content: 'hi', explicitSkillId: 'structured-answer' }),
    ).toThrow(SkillUnavailableError);
  });

  it('re-verifies SHA-256 on demand and rejects files tampered after admission', () => {
    const dir = makeTempSkillsDir();
    const filePath = join(dir, 'structured-answer/1.0.0/SKILL.md');
    const originalBody = '# Structured Answer\nOriginal verified body.\n';
    mkdirSync(join(dir, 'structured-answer/1.0.0'), { recursive: true });
    writeFileSync(filePath, originalBody, 'utf8');
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        skills: [
          {
            id: 'structured-answer',
            version: '1.0.0',
            description: 'Structured answer',
            taskTypes: ['structured_answer'],
            entry: 'structured-answer/1.0.0/SKILL.md',
            sha256: sha256(originalBody),
          },
        ],
      }),
      'utf8',
    );

    const catalog = new SkillCatalogService(dir);
    catalog.onModuleInit();

    const admitted = catalog.resolveSkillForAdmission({
      content: '/structured-answer compare A and B',
      explicitSkillId: undefined,
    });
    expect(admitted.pinned).not.toBeNull();

    // Valid before tampering.
    expect(catalog.loadVerifiedSkillBody(admitted.pinned!)).toBe(originalBody);

    // Tamper file on disk after admission.
    writeFileSync(filePath, '# TAMPERED\nInjected instructions.\n', 'utf8');

    expect(() => catalog.loadVerifiedSkillBody(admitted.pinned!)).toThrow(SkillIntegrityError);
  });
});
