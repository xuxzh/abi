import {
  SkillManifestSchema,
  type PinnedSkillSnapshot,
  type SkillManifestEntry,
  type SkillMetadata,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleInit,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';

export class SkillUnavailableError extends ConflictException {
  constructor(public readonly skillId: string) {
    super({
      errorCode: 'CONFLICT',
      messageKey: 'task.skillUnavailable',
    });
  }
}

export class SkillIntegrityError extends ConflictException {
  constructor(public readonly skillId: string) {
    super({
      errorCode: 'CONFLICT',
      messageKey: 'task.skillIntegrityFailed',
    });
  }
}

interface CatalogEntry {
  readonly metadata: SkillMetadata;
  readonly entry: string;
}

type InvalidReason = 'integrity' | 'unavailable';

export interface SkillResolutionResult {
  readonly pinned: PinnedSkillSnapshot | null;
  readonly effectiveContent: string;
}

const SLASH_COMMAND_PATTERN = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+([\s\S]*))?$/;

interface AutoMatchRule {
  readonly skillId: string;
  readonly pattern: RegExp;
}

const AUTO_MATCH_RULES: readonly AutoMatchRule[] = [
  {
    skillId: 'data-discovery',
    pattern:
      /(?:data[- ]discovery|schema\b|catalog\b|table\s+grain|metric\s+definition|semantic\s+catalog|数据发现|数据目录|表结构|字段说明|指标口径|语义目录)/i,
  },
  {
    skillId: 'sql-development',
    pattern:
      /(?:sql[- ]development|\bwrite\s+(?:a\s+)?sql\b|\bgenerate\s+sql\b|\bsql\s+query\b|\bjoin\b|\bcte\b|写.*sql|生成.*sql|sql\s*开发|查询优化|编写.*查询)/i,
  },
  {
    skillId: 'trend-analysis',
    pattern:
      /(?:trend[- ]analysis|\btrend\b|\bmom\b|\byoy\b|period[- ]over[- ]period|growth\s+rate|inflection|趋势分析|趋势|同比|环比|拐点|波动)/i,
  },
  {
    skillId: 'structured-answer',
    pattern:
      /(?:step[- ]by[- ]step|pros\s+and\s+cons|compare\b|comparison\b|breakdown\b|trade[- ]?offs?\b|方案比较|对比分析|问题拆解|分步拆解|结构化回答|结构化分析)/i,
  },
];

function computeSha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function defaultSkillsDir(configuredDir?: string | null): string {
  const envDir = configuredDir?.trim();
  if (envDir) {
    return resolve(envDir);
  }
  const candidates = [
    resolve(process.cwd(), 'skills'),
    resolve(process.cwd(), '../../skills'),
    resolve(process.cwd(), '../skills'),
    '/repo/skills',
  ];
  for (const candidate of candidates) {
    if (existsSync(resolve(candidate, 'manifest.json'))) {
      return candidate;
    }
  }
  return resolve(process.cwd(), '../../skills');
}

function isSafeMarkdownEntry(entryPath: string): boolean {
  if (!entryPath || isAbsolute(entryPath)) return false;
  if (entryPath.includes('\\') || entryPath.includes('\0')) return false;
  const segments = entryPath.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return false;
  return extname(entryPath).toLowerCase() === '.md';
}

function resolveContainedFile(skillsRootReal: string, entryPath: string): string | null {
  if (!isSafeMarkdownEntry(entryPath)) return null;
  const candidate = resolve(skillsRootReal, entryPath);
  if (!existsSync(candidate)) return null;
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    return null;
  }
  const rel = relative(skillsRootReal, realCandidate);
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }
  const st = statSync(realCandidate);
  if (!st.isFile()) return null;
  return realCandidate;
}

export const SKILL_CATALOG_ROOT = Symbol('SKILL_CATALOG_ROOT');

@Injectable()
export class SkillCatalogService implements OnModuleInit {
  private readonly logger = new Logger(SkillCatalogService.name);
  private readonly skillsRoot: string;
  private skillsRootReal: string | null = null;
  private readonly validSkills = new Map<string, CatalogEntry>();
  private readonly invalidSkills = new Map<string, InvalidReason>();

  constructor(
    @Optional() @Inject(SKILL_CATALOG_ROOT) skillsRoot?: string,
    @Optional() @Inject(APP_CONFIG) config?: AppConfig,
  ) {
    this.skillsRoot = skillsRoot ? resolve(skillsRoot) : defaultSkillsDir(config?.skillsDir);
  }

  onModuleInit(): void {
    this.reload();
  }

  /**
   * Validates `manifest.json` and verifies each skill entry's path containment,
   * file type (Markdown only, no scripts), and SHA-256 digest.
   * Stores metadata only in memory — file bodies are loaded lazily on demand.
   */
  reload(): void {
    this.validSkills.clear();
    this.invalidSkills.clear();
    this.skillsRootReal = null;

    if (!existsSync(this.skillsRoot)) {
      this.logger.warn(`Skills directory not found: ${this.skillsRoot}`);
      return;
    }

    let rootReal: string;
    try {
      rootReal = realpathSync(this.skillsRoot);
    } catch {
      this.logger.warn(`Skills directory cannot be resolved: ${this.skillsRoot}`);
      return;
    }
    this.skillsRootReal = rootReal;

    const manifestPath = resolve(rootReal, 'manifest.json');
    if (!existsSync(manifestPath)) {
      this.logger.warn(`Skills manifest not found: ${manifestPath}`);
      return;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      this.logger.warn(
        `Invalid JSON in skills manifest: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return;
    }

    const parsed = SkillManifestSchema.safeParse(rawJson);
    if (!parsed.success) {
      this.logger.warn('Skills manifest failed strict schema validation; no skills loaded.');
      return;
    }

    const seenIds = new Set<string>();
    for (const entry of parsed.data.skills) {
      if (seenIds.has(entry.id)) {
        this.invalidSkills.set(entry.id, 'unavailable');
        this.validSkills.delete(entry.id);
        this.logger.warn(`Duplicate skill id rejected: ${entry.id}`);
        continue;
      }
      seenIds.add(entry.id);

      const validation = this.verifyManifestEntry(rootReal, entry);
      if (validation !== 'ok') {
        this.invalidSkills.set(entry.id, validation);
        this.logger.warn(`Built-in skill rejected (${validation}): ${entry.id}@${entry.version}`);
        continue;
      }

      this.validSkills.set(entry.id, {
        metadata: {
          id: entry.id,
          version: entry.version,
          description: entry.description,
          taskTypes: [...entry.taskTypes],
          sha256: entry.sha256,
        },
        entry: entry.entry,
      });
    }
  }

  /** Returns metadata-only catalog of valid built-in skills. */
  listSkills(): SkillMetadata[] {
    return [...this.validSkills.values()].map((item) => ({
      ...item.metadata,
      taskTypes: [...item.metadata.taskTypes],
    }));
  }

  /**
   * Resolves at most one skill for a new task submission.
   * Precedence: explicit `skillId` > `/<skill-id>` slash prefix > deterministic auto-match.
   * Explicitly requesting a missing, invalid, or integrity-failed skill throws.
   * Plain chat without a selected skill continues working even if a skill failed validation.
   */
  resolveSkillForAdmission(input: {
    readonly content: string;
    readonly explicitSkillId: string | null | undefined;
  }): SkillResolutionResult {
    const slashMatch = SLASH_COMMAND_PATTERN.exec(input.content.trimStart());
    const slashCandidate = slashMatch?.[1] ?? null;
    const isKnownSlashSkill =
      slashCandidate !== null &&
      (this.validSkills.has(slashCandidate) || this.invalidSkills.has(slashCandidate));
    const slashSkillId = isKnownSlashSkill ? slashCandidate : null;
    const strippedSlashContent =
      slashSkillId && slashMatch
        ? (slashMatch[2] ?? '').trim() || input.content
        : input.content;

    // 1. Explicit `skillId` parameter wins.
    if (typeof input.explicitSkillId === 'string') {
      const entry = this.requireValidSkill(input.explicitSkillId);
      return {
        pinned: {
          id: entry.metadata.id,
          version: entry.metadata.version,
          sha256: entry.metadata.sha256,
          entry: entry.entry,
          selectionSource: 'explicit_param',
        },
        effectiveContent: slashSkillId === entry.metadata.id ? strippedSlashContent : input.content,
      };
    }

    // 2. Explicit `/<skill-id>` slash command wins over auto-selection and fails closed if tampered.
    if (slashSkillId) {
      const entry = this.requireValidSkill(slashSkillId);
      return {
        pinned: {
          id: entry.metadata.id,
          version: entry.metadata.version,
          sha256: entry.metadata.sha256,
          entry: entry.entry,
          selectionSource: 'slash_command',
        },
        effectiveContent: strippedSlashContent,
      };
    }

    // 3. Explicit null clears auto-selection.
    if (input.explicitSkillId === null) {
      return {
        pinned: null,
        effectiveContent: input.content,
      };
    }

    // 4. Deterministic auto-match (at most 1 skill, only if valid and loaded).
    for (const rule of AUTO_MATCH_RULES) {
      const entry = this.validSkills.get(rule.skillId);
      if (entry && rule.pattern.test(input.content)) {
        return {
          pinned: {
            id: entry.metadata.id,
            version: entry.metadata.version,
            sha256: entry.metadata.sha256,
            entry: entry.entry,
            selectionSource: 'auto_match',
          },
          effectiveContent: input.content,
        };
      }
    }

    return {
      pinned: null,
      effectiveContent: input.content,
    };
  }

  /**
   * Loads the skill Markdown body on demand, re-checking directory containment,
   * file type, manifest version/digest, and the pinned admission snapshot.
   */
  loadVerifiedSkillBody(pinned: PinnedSkillSnapshot): string {
    if (!this.skillsRootReal) {
      throw new SkillIntegrityError(pinned.id);
    }
    const catalogEntry = this.validSkills.get(pinned.id);
    if (!catalogEntry) {
      throw new SkillIntegrityError(pinned.id);
    }
    if (
      catalogEntry.metadata.version !== pinned.version ||
      catalogEntry.metadata.sha256 !== pinned.sha256 ||
      catalogEntry.entry !== pinned.entry
    ) {
      throw new SkillIntegrityError(pinned.id);
    }

    const realFile = resolveContainedFile(this.skillsRootReal, pinned.entry);
    if (!realFile) {
      throw new SkillIntegrityError(pinned.id);
    }

    let bytes: Buffer;
    try {
      bytes = readFileSync(realFile);
    } catch {
      throw new SkillIntegrityError(pinned.id);
    }

    if (computeSha256Hex(bytes) !== pinned.sha256) {
      throw new SkillIntegrityError(pinned.id);
    }

    return bytes.toString('utf8');
  }

  private requireValidSkill(skillId: string): CatalogEntry {
    const trimmed = skillId.trim();
    if (!trimmed) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'task.skillUnavailable',
      });
    }
    const invalidReason = this.invalidSkills.get(trimmed);
    if (invalidReason === 'integrity') {
      throw new SkillIntegrityError(trimmed);
    }
    const entry = this.validSkills.get(trimmed);
    if (!entry) {
      throw new SkillUnavailableError(trimmed);
    }
    return entry;
  }

  private verifyManifestEntry(rootReal: string, entry: SkillManifestEntry): 'ok' | InvalidReason {
    const realFile = resolveContainedFile(rootReal, entry.entry);
    if (!realFile) {
      return 'unavailable';
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(realFile);
    } catch {
      return 'unavailable';
    }
    return computeSha256Hex(bytes) === entry.sha256 ? 'ok' : 'integrity';
  }
}
