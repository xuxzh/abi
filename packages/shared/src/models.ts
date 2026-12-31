import { z } from 'zod';

export const MODEL_PROVIDER_PROTOCOLS = [
  'openai_chat_completions',
  'anthropic_messages',
] as const;
export const ModelProviderProtocolSchema = z.enum(MODEL_PROVIDER_PROTOCOLS);
export type ModelProviderProtocol = z.infer<typeof ModelProviderProtocolSchema>;

export const MODEL_PROVIDER_AUTH_MODES = ['api_key', 'none'] as const;
export const ModelProviderAuthModeSchema = z.enum(MODEL_PROVIDER_AUTH_MODES);
export type ModelProviderAuthMode = z.infer<typeof ModelProviderAuthModeSchema>;

export const MODEL_PROVIDER_STATUSES = ['active', 'disabled', 'archived'] as const;
export const ModelProviderStatusSchema = z.enum(MODEL_PROVIDER_STATUSES);
export type ModelProviderStatus = z.infer<typeof ModelProviderStatusSchema>;

export const MODEL_STATUSES = ['active', 'disabled', 'archived'] as const;
export const ModelStatusSchema = z.enum(MODEL_STATUSES);
export type ModelStatus = z.infer<typeof ModelStatusSchema>;

export const MODEL_SECRET_KINDS = ['api_key', 'extra_headers'] as const;
export const ModelSecretKindSchema = z.enum(MODEL_SECRET_KINDS);
export type ModelSecretKind = z.infer<typeof ModelSecretKindSchema>;

export const MODEL_CURRENCIES = ['CNY', 'USD'] as const;
export const ModelCurrencySchema = z.enum(MODEL_CURRENCIES);
export type ModelCurrency = z.infer<typeof ModelCurrencySchema>;

export const MODEL_PROBE_STATUSES = ['unknown', 'passed', 'failed'] as const;
export const ModelProbeStatusSchema = z.enum(MODEL_PROBE_STATUSES);
export type ModelProbeStatus = z.infer<typeof ModelProbeStatusSchema>;

export const MODEL_EXTRA_HEADER_MAX_COUNT = 16;
export const MODEL_EXTRA_HEADER_NAME_MAX_LENGTH = 64;
export const MODEL_EXTRA_HEADER_VALUE_MAX_LENGTH = 4096;

export const FORBIDDEN_MODEL_EXTRA_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'x-api-key',
  'anthropic-version',
  'content-type',
  'accept',
  'accept-encoding',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;
const HEADER_NAME_REGEX = /^[A-Za-z0-9-]+$/;
const DECIMAL_PRICE_REGEX = /^\d+(?:\.\d{1,6})?$/;

export function normalizeProviderBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  const scheme = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const defaultPort = scheme === 'https:' ? '443' : '80';
  const portPart = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : '';
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${scheme}//${host}${portPart}${path}`;
}

export function hasProviderTargetChanged(
  previous: { readonly protocol: ModelProviderProtocol; readonly baseUrl: string },
  next: { readonly protocol: ModelProviderProtocol; readonly baseUrl: string },
): boolean {
  if (previous.protocol !== next.protocol) {
    return true;
  }
  return normalizeProviderBaseUrl(previous.baseUrl) !== normalizeProviderBaseUrl(next.baseUrl);
}

export const ModelProviderBaseUrlSchema = z
  .string()
  .superRefine((raw, ctx) => {
    if (CONTROL_CHAR_REGEX.test(raw)) {
      ctx.addIssue({ code: 'custom', message: 'Base URL must not contain control characters' });
    }
  })
  .transform((raw) => raw.trim())
  .pipe(
    z
      .string()
      .min(1)
      .max(512)
      .superRefine((value, ctx) => {
        if (CONTROL_CHAR_REGEX.test(value)) {
          ctx.addIssue({ code: 'custom', message: 'Base URL must not contain control characters' });
          return;
        }
        let parsed: URL;
        try {
          parsed = new URL(value);
        } catch {
          ctx.addIssue({ code: 'custom', message: 'Base URL must be a valid HTTP or HTTPS URL' });
          return;
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          ctx.addIssue({ code: 'custom', message: 'Base URL must use https:// or http://' });
          return;
        }
        if (parsed.username !== '' || parsed.password !== '') {
          ctx.addIssue({
            code: 'custom',
            message: 'Base URL must not contain embedded credentials',
          });
          return;
        }
        if (parsed.search !== '' || value.includes('?')) {
          ctx.addIssue({ code: 'custom', message: 'Base URL must not contain query parameters' });
          return;
        }
        if (parsed.hash !== '' || value.includes('#')) {
          ctx.addIssue({ code: 'custom', message: 'Base URL must not contain a URL fragment' });
          return;
        }
      }),
  );

export const ModelProviderExtraHeadersSchema = z
  .record(z.string(), z.string())
  .superRefine((headers, ctx) => {
    const entries = Object.entries(headers);
    if (entries.length > MODEL_EXTRA_HEADER_MAX_COUNT) {
      ctx.addIssue({
        code: 'custom',
        message: `At most ${MODEL_EXTRA_HEADER_MAX_COUNT} extra headers are allowed`,
      });
      return;
    }
    const seenLower = new Set<string>();
    for (const [rawName, rawValue] of entries) {
      const name = rawName.trim();
      if (
        name.length === 0 ||
        name.length > MODEL_EXTRA_HEADER_NAME_MAX_LENGTH ||
        !HEADER_NAME_REGEX.test(name)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Extra header name is invalid or exceeds maximum length',
        });
        continue;
      }
      const lower = name.toLowerCase();
      if (FORBIDDEN_MODEL_EXTRA_HEADERS.has(lower)) {
        ctx.addIssue({
          code: 'custom',
          message: `Header "${name}" is controlled by the platform and cannot be overridden`,
        });
        continue;
      }
      if (seenLower.has(lower)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate extra header "${name}"`,
        });
        continue;
      }
      seenLower.add(lower);

      if (rawValue.length > MODEL_EXTRA_HEADER_VALUE_MAX_LENGTH || CONTROL_CHAR_REGEX.test(rawValue)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Extra header value is invalid or exceeds maximum length',
        });
      }
    }
  });

export const DecimalUnitPriceSchema = z
  .string()
  .trim()
  .min(1)
  .max(24)
  .regex(DECIMAL_PRICE_REGEX, 'Price must be a non-negative decimal with at most 6 decimal places');

export const NullableDecimalUnitPriceSchema = DecimalUnitPriceSchema.nullable().optional();

export const ModelCapabilityEvidenceSchema = z
  .object({
    textReady: z.boolean(),
    streamingReady: z.boolean(),
    toolCallingStatus: ModelProbeStatusSchema,
    usageStatus: ModelProbeStatusSchema,
    cancelStatus: ModelProbeStatusSchema,
    probedAt: z.string().nullable(),
    probedConfigVersion: z.number().int().min(1).nullable(),
  })
  .strict();
export type ModelCapabilityEvidence = z.infer<typeof ModelCapabilityEvidenceSchema>;

export function isModelChatReady(input: {
  readonly providerStatus: ModelProviderStatus;
  readonly modelStatus: ModelStatus;
  readonly textReady: boolean;
  readonly streamingReady: boolean;
}): boolean {
  return (
    input.providerStatus === 'active' &&
    input.modelStatus === 'active' &&
    input.textReady &&
    input.streamingReady
  );
}

export const ModelProviderSummarySchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(128),
    protocol: ModelProviderProtocolSchema,
    baseUrl: z.string().min(1).max(512),
    authMode: ModelProviderAuthModeSchema,
    allowPrivateHttp: z.boolean(),
    hasApiKey: z.boolean(),
    hasExtraHeaders: z.boolean(),
    extraHeaderNames: z.array(z.string()),
    status: ModelProviderStatusSchema,
    configVersion: z.number().int().min(1),
    modelCount: z.number().int().min(0),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type ModelProviderSummary = z.infer<typeof ModelProviderSummarySchema>;

export const ModelProviderListResponseSchema = z
  .object({
    items: z.array(ModelProviderSummarySchema),
  })
  .strict();
export type ModelProviderListResponse = z.infer<typeof ModelProviderListResponseSchema>;

export const CreateModelProviderRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    protocol: ModelProviderProtocolSchema,
    baseUrl: ModelProviderBaseUrlSchema,
    authMode: ModelProviderAuthModeSchema,
    apiKey: z.string().trim().min(1).max(4096).optional(),
    extraHeaders: ModelProviderExtraHeadersSchema.optional(),
    allowPrivateHttp: z.boolean().optional().default(false),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.authMode === 'api_key' && !data.apiKey) {
      ctx.addIssue({
        code: 'custom',
        path: ['apiKey'],
        message: 'API key is required when authMode is api_key',
      });
    }
    if (data.authMode === 'none' && data.apiKey !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['apiKey'],
        message: 'API key must be omitted when authMode is none',
      });
    }
  });
export type CreateModelProviderRequest = z.infer<typeof CreateModelProviderRequestSchema>;

export const UpdateModelProviderRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    protocol: ModelProviderProtocolSchema.optional(),
    baseUrl: ModelProviderBaseUrlSchema.optional(),
    authMode: ModelProviderAuthModeSchema.optional(),
    apiKey: z.string().trim().min(1).max(4096).optional(),
    extraHeaders: ModelProviderExtraHeadersSchema.nullable().optional(),
    allowPrivateHttp: z.boolean().optional(),
  })
  .strict();
export type UpdateModelProviderRequest = z.infer<typeof UpdateModelProviderRequestSchema>;

export const TestModelProviderConnectionRequestSchema = z
  .object({
    protocol: ModelProviderProtocolSchema.optional(),
    baseUrl: ModelProviderBaseUrlSchema.optional(),
    authMode: ModelProviderAuthModeSchema.optional(),
    apiKey: z.string().trim().min(1).max(4096).optional(),
    extraHeaders: ModelProviderExtraHeadersSchema.nullable().optional(),
    allowPrivateHttp: z.boolean().optional(),
  })
  .strict();
export type TestModelProviderConnectionRequest = z.infer<
  typeof TestModelProviderConnectionRequestSchema
>;

export const TestModelProviderConnectionResponseSchema = z
  .object({
    ok: z.boolean(),
    durationMs: z.number().int().min(0),
    statusCode: z.number().int().nullable(),
    errorCode: z.string().nullable(),
  })
  .strict();
export type TestModelProviderConnectionResponse = z.infer<
  typeof TestModelProviderConnectionResponseSchema
>;

export const ModelSummarySchema = z
  .object({
    id: z.string().uuid(),
    providerId: z.string().uuid(),
    providerName: z.string().min(1).max(128),
    providerProtocol: ModelProviderProtocolSchema,
    providerStatus: ModelProviderStatusSchema,
    upstreamModelId: z.string().min(1).max(128),
    displayName: z.string().min(1).max(128),
    contextWindowTokens: z.number().int().min(1),
    maxOutputTokens: z.number().int().min(1),
    currency: ModelCurrencySchema,
    inputPricePerMillion: z.string().nullable(),
    outputPricePerMillion: z.string().nullable(),
    cacheReadPricePerMillion: z.string().nullable(),
    cacheWritePricePerMillion: z.string().nullable(),
    capabilityEvidence: ModelCapabilityEvidenceSchema,
    chatReady: z.boolean(),
    status: ModelStatusSchema,
    configVersion: z.number().int().min(1),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type ModelSummary = z.infer<typeof ModelSummarySchema>;

export const ModelListResponseSchema = z
  .object({
    items: z.array(ModelSummarySchema),
  })
  .strict();
export type ModelListResponse = z.infer<typeof ModelListResponseSchema>;

export const CreateModelRequestSchema = z
  .object({
    upstreamModelId: z.string().trim().min(1).max(128),
    displayName: z.string().trim().min(1).max(128),
    contextWindowTokens: z.number().int().min(1).max(10_000_000),
    maxOutputTokens: z.number().int().min(1).max(1_000_000),
    currency: ModelCurrencySchema,
    inputPricePerMillion: NullableDecimalUnitPriceSchema,
    outputPricePerMillion: NullableDecimalUnitPriceSchema,
    cacheReadPricePerMillion: NullableDecimalUnitPriceSchema,
    cacheWritePricePerMillion: NullableDecimalUnitPriceSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.maxOutputTokens > data.contextWindowTokens) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxOutputTokens'],
        message: 'maxOutputTokens must not exceed contextWindowTokens',
      });
    }
  });
export type CreateModelRequest = z.infer<typeof CreateModelRequestSchema>;

export const UpdateModelRequestSchema = z
  .object({
    upstreamModelId: z.string().trim().min(1).max(128).optional(),
    displayName: z.string().trim().min(1).max(128).optional(),
    contextWindowTokens: z.number().int().min(1).max(10_000_000).optional(),
    maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
    currency: ModelCurrencySchema.optional(),
    inputPricePerMillion: NullableDecimalUnitPriceSchema,
    outputPricePerMillion: NullableDecimalUnitPriceSchema,
    cacheReadPricePerMillion: NullableDecimalUnitPriceSchema,
    cacheWritePricePerMillion: NullableDecimalUnitPriceSchema,
  })
  .strict();
export type UpdateModelRequest = z.infer<typeof UpdateModelRequestSchema>;

export const ArchiveModelProviderResponseSchema = z
  .object({
    provider: ModelProviderSummarySchema,
    archivedModelCount: z.number().int().min(0),
    clearedSecretCount: z.number().int().min(0),
  })
  .strict();
export type ArchiveModelProviderResponse = z.infer<typeof ArchiveModelProviderResponseSchema>;

export const ModelListQuerySchema = z
  .object({
    includeArchived: z
      .preprocess((value) => {
        if (value === 'true' || value === true) return true;
        if (value === 'false' || value === false || value === undefined || value === '') return false;
        return value;
      }, z.boolean())
      .default(false),
  })
  .strict();
export type ModelListQuery = z.infer<typeof ModelListQuerySchema>;

export const MODEL_PROBE_MAX_CALLS = 3;
export const MODEL_PROBE_MAX_OUTPUT_TOKENS = 128;
export const MODEL_PROBE_TIMEOUT_MS = 30_000;
export const MODEL_PROBE_RATE_LIMIT_PER_MINUTE = 5;
export const MODEL_PROBE_MAX_GLOBAL_CONCURRENCY = 2;

export const RunModelCapabilityProbeRequestSchema = z
  .object({
    includeCancelCheck: z.boolean().optional().default(true),
  })
  .strict();
export type RunModelCapabilityProbeRequest = z.infer<typeof RunModelCapabilityProbeRequestSchema>;

export const ModelProbeItemResultSchema = z
  .object({
    status: ModelProbeStatusSchema,
    durationMs: z.number().int().min(0),
    errorCode: z.string().nullable(),
  })
  .strict();
export type ModelProbeItemResult = z.infer<typeof ModelProbeItemResultSchema>;

export const ModelProbeStreamingResultSchema = ModelProbeItemResultSchema.extend({
  deltaCount: z.number().int().min(0),
}).strict();
export type ModelProbeStreamingResult = z.infer<typeof ModelProbeStreamingResultSchema>;

export const ModelProbeUsageResultSchema = z
  .object({
    status: ModelProbeStatusSchema,
    inputTokens: z.number().int().min(0).nullable(),
    outputTokens: z.number().int().min(0).nullable(),
    cacheReadTokens: z.number().int().min(0).nullable(),
    cacheWriteTokens: z.number().int().min(0).nullable(),
  })
  .strict();
export type ModelProbeUsageResult = z.infer<typeof ModelProbeUsageResultSchema>;

export const ModelProbeCancelResultSchema = z
  .object({
    status: ModelProbeStatusSchema,
    localStopped: z.boolean(),
    upstreamStopped: z.boolean(),
    durationMs: z.number().int().min(0),
    errorCode: z.string().nullable(),
  })
  .strict();
export type ModelProbeCancelResult = z.infer<typeof ModelProbeCancelResultSchema>;

export const RunModelCapabilityProbeResponseSchema = z
  .object({
    probeId: z.string().uuid(),
    modelId: z.string().uuid(),
    providerId: z.string().uuid(),
    providerConfigVersion: z.number().int().min(1),
    modelConfigVersion: z.number().int().min(1),
    probedAt: z.string(),
    totalDurationMs: z.number().int().min(0),
    callsExecuted: z.number().int().min(0).max(MODEL_PROBE_MAX_CALLS),
    text: ModelProbeItemResultSchema,
    streaming: ModelProbeStreamingResultSchema,
    toolCalling: ModelProbeItemResultSchema,
    usage: ModelProbeUsageResultSchema,
    cancel: ModelProbeCancelResultSchema,
    evidenceApplied: z.boolean(),
    staleConfigChanged: z.boolean(),
    chatReady: z.boolean(),
  })
  .strict();
export type RunModelCapabilityProbeResponse = z.infer<typeof RunModelCapabilityProbeResponseSchema>;

export const AvailableModelItemSchema = z
  .object({
    id: z.string().uuid(),
    providerId: z.string().uuid(),
    providerName: z.string().min(1).max(128),
    providerProtocol: ModelProviderProtocolSchema,
    providerConfigVersion: z.number().int().min(1),
    upstreamModelId: z.string().min(1).max(128),
    displayName: z.string().min(1).max(128),
    contextWindowTokens: z.number().int().min(1),
    maxOutputTokens: z.number().int().min(1),
    currency: ModelCurrencySchema,
    inputPricePerMillion: z.string().nullable(),
    outputPricePerMillion: z.string().nullable(),
    cacheReadPricePerMillion: z.string().nullable(),
    cacheWritePricePerMillion: z.string().nullable(),
    toolCallingStatus: ModelProbeStatusSchema,
    usageStatus: ModelProbeStatusSchema,
    cancelStatus: ModelProbeStatusSchema,
    isDefault: z.boolean(),
  })
  .strict();
export type AvailableModelItem = z.infer<typeof AvailableModelItemSchema>;

export const AvailableModelCatalogResponseSchema = z
  .object({
    items: z.array(AvailableModelItemSchema),
    defaultModelId: z.string().uuid().nullable(),
  })
  .strict();
export type AvailableModelCatalogResponse = z.infer<typeof AvailableModelCatalogResponseSchema>;

export const CreateModelRoleGrantRequestSchema = z
  .object({
    roleId: z.string().uuid(),
  })
  .strict();
export type CreateModelRoleGrantRequest = z.infer<typeof CreateModelRoleGrantRequestSchema>;

export const DefaultModelSettingResponseSchema = z
  .object({
    modelId: z.string().uuid().nullable(),
    version: z.number().int().min(1),
    updatedBy: z.string().uuid().nullable(),
    updatedAt: z.string(),
  })
  .strict();
export type DefaultModelSettingResponse = z.infer<typeof DefaultModelSettingResponseSchema>;

export const UpdateDefaultModelRequestSchema = z
  .object({
    modelId: z.string().uuid().nullable(),
    version: z.number().int().min(1),
  })
  .strict();
export type UpdateDefaultModelRequest = z.infer<typeof UpdateDefaultModelRequestSchema>;

export interface ResolveSelectedModelInput {
  readonly availableModelIds: readonly string[];
  readonly explicitModelId?: string | null;
  readonly conversationLastModelId?: string | null;
  readonly defaultModelId?: string | null;
}

export type ModelSelectionResolution =
  | {
      readonly status: 'selected';
      readonly modelId: string;
      readonly source: 'explicit' | 'conversation' | 'default' | 'single_candidate';
    }
  | {
      readonly status: 'reconfirmation_required';
      readonly invalidModelId: string;
      readonly source: 'explicit' | 'conversation';
    }
  | {
      readonly status: 'selection_required';
      readonly candidateCount: number;
    }
  | {
      readonly status: 'unavailable';
      readonly candidateCount: 0;
    };

/**
 * Resolve which model to use for a turn per ADR 0004 Q15:
 * 1. Explicit choice (if invalid, force reconfirmation)
 * 2. Current conversation's last model (if invalid, force reconfirmation — takes priority over auto-selection)
 * 3. Instance default model (if available)
 * 4. Sole available candidate (if exactly one)
 * 5. Otherwise require explicit selection (multiple candidates) or report unavailable (zero candidates)
 */
export function resolveSelectedModel(input: ResolveSelectedModelInput): ModelSelectionResolution {
  const uniqueIds = [...new Set(input.availableModelIds)];
  const availableSet = new Set(uniqueIds);

  if (input.explicitModelId) {
    if (availableSet.has(input.explicitModelId)) {
      return { status: 'selected', modelId: input.explicitModelId, source: 'explicit' };
    }
    return {
      status: 'reconfirmation_required',
      invalidModelId: input.explicitModelId,
      source: 'explicit',
    };
  }

  if (input.conversationLastModelId) {
    if (availableSet.has(input.conversationLastModelId)) {
      return { status: 'selected', modelId: input.conversationLastModelId, source: 'conversation' };
    }
    return {
      status: 'reconfirmation_required',
      invalidModelId: input.conversationLastModelId,
      source: 'conversation',
    };
  }

  if (input.defaultModelId && availableSet.has(input.defaultModelId)) {
    return { status: 'selected', modelId: input.defaultModelId, source: 'default' };
  }

  if (uniqueIds.length === 1) {
    return { status: 'selected', modelId: uniqueIds[0]!, source: 'single_candidate' };
  }

  if (uniqueIds.length > 1) {
    return { status: 'selection_required', candidateCount: uniqueIds.length };
  }

  return { status: 'unavailable', candidateCount: 0 };
}
