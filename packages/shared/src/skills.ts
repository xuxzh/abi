import { z } from 'zod';

export const SkillIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Skill ID must be lowercase kebab-case');
export type SkillId = z.infer<typeof SkillIdSchema>;

export const SkillVersionSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, 'Skill version must be semver x.y.z');

export const SkillSha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, 'Skill sha256 must be 64 lowercase hex characters');

export const SkillSelectionSourceSchema = z.enum([
  'explicit_param',
  'slash_command',
  'auto_match',
]);
export type SkillSelectionSource = z.infer<typeof SkillSelectionSourceSchema>;

/**
 * Static manifest entry schema for built-in read-only skills (ADR 0004 Q1, Q18).
 * `.strict()` rejects scripts, permission escalation fields, or unknown properties.
 */
export const SkillManifestEntrySchema = z
  .object({
    id: SkillIdSchema,
    version: SkillVersionSchema,
    description: z.string().min(1).max(512),
    taskTypes: z.array(z.string().min(1).max(64)).min(1).max(16),
    entry: z.string().min(1).max(256),
    sha256: SkillSha256Schema,
  })
  .strict();
export type SkillManifestEntry = z.infer<typeof SkillManifestEntrySchema>;

export const SkillManifestSchema = z
  .object({
    manifestVersion: z.literal(1),
    skills: z.array(SkillManifestEntrySchema).max(64),
  })
  .strict();
export type SkillManifest = z.infer<typeof SkillManifestSchema>;

/** Metadata-only representation exposed to the workbench and API callers. */
export const SkillMetadataSchema = z
  .object({
    id: SkillIdSchema,
    version: SkillVersionSchema,
    description: z.string().min(1).max(512),
    taskTypes: z.array(z.string().min(1).max(64)),
    sha256: SkillSha256Schema,
  })
  .strict();
export type SkillMetadata = z.infer<typeof SkillMetadataSchema>;

export const SkillListResponseSchema = z
  .object({
    items: z.array(SkillMetadataSchema),
  })
  .strict();
export type SkillListResponse = z.infer<typeof SkillListResponseSchema>;

/** Pinned snapshot persisted on `abi_agent_task.config_snapshot.skill` at admission time. */
export const PinnedSkillSnapshotSchema = z
  .object({
    id: SkillIdSchema,
    version: SkillVersionSchema,
    sha256: SkillSha256Schema,
    entry: z.string().min(1).max(256),
    selectionSource: SkillSelectionSourceSchema,
  })
  .strict();
export type PinnedSkillSnapshot = z.infer<typeof PinnedSkillSnapshotSchema>;
