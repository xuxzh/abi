import {
  ModelProviderBaseUrlSchema,
  type ModelCurrency,
  type ModelProviderProtocol,
} from '@abi/shared';
import {
  ALL_EVAL_PROTOCOLS,
  HARD_CAP_MAX_CALLS,
  HARD_CAP_MAX_OUTPUT_TOKENS,
  HARD_CAP_TIMEOUT_MS,
  UNVERIFIED_MISSING_ENDPOINT_LABEL,
  type RealEvalBoundsConfig,
  type RealEvalGuardDecision,
  type RealProtocolTargetConfig,
} from './ai-eval.types.js';

const DECIMAL_PRICE_RE = /^\d+(?:\.\d{1,8})?$/;

function parseBooleanFlag(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'true';
}

function parsePositiveInt(
  raw: string | undefined,
  envKey: string,
  hardCap: number,
  errors: string[],
): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    errors.push(`Missing required bound: ${envKey}`);
    return null;
  }
  if (!/^\d+$/.test(trimmed)) {
    errors.push(`Invalid positive integer for ${envKey}`);
    return null;
  }
  const value = Number.parseInt(trimmed, 10);
  if (value <= 0) {
    errors.push(`${envKey} must be > 0`);
    return null;
  }
  if (value > hardCap) {
    errors.push(`${envKey} exceeds hard cap of ${hardCap}`);
    return null;
  }
  return value;
}

function parseDecimalToScaled(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (!DECIMAL_PRICE_RE.test(trimmed)) return null;
  const [whole = '0', frac = ''] = trimmed.split('.');
  return BigInt(whole) * 100_000_000n + BigInt(frac.padEnd(8, '0'));
}

function formatScaled(value: bigint): string {
  const whole = value / 100_000_000n;
  const frac = (value % 100_000_000n).toString().padStart(8, '0');
  return `${whole}.${frac}`;
}

function parseOptionalPrice(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return /^\d+(?:\.\d{1,6})?$/.test(trimmed) ? trimmed : null;
}

function parseCurrency(raw: string | undefined): ModelCurrency {
  return raw?.trim().toUpperCase() === 'CNY' ? 'CNY' : 'USD';
}

function parseProtocolTarget(
  env: Record<string, string | undefined>,
  protocol: ModelProviderProtocol,
  prefix: 'ABI_REAL_AI_OPENAI' | 'ABI_REAL_AI_ANTHROPIC',
  errors: string[],
): RealProtocolTargetConfig | null {
  const baseUrl = env[`${prefix}_BASE_URL`]?.trim();
  const model = env[`${prefix}_MODEL`]?.trim();
  const apiKey = env[`${prefix}_API_KEY`]?.trim();

  if (!baseUrl && !model && !apiKey) {
    return null;
  }
  if (!baseUrl || !model || !apiKey) {
    errors.push(
      `Incomplete target config for ${protocol}: ${prefix}_BASE_URL, ${prefix}_MODEL, and ${prefix}_API_KEY must all be provided`,
    );
    return null;
  }

  const urlCheck = ModelProviderBaseUrlSchema.safeParse(baseUrl);
  if (!urlCheck.success) {
    errors.push(`Invalid ${prefix}_BASE_URL for ${protocol}`);
    return null;
  }

  return {
    protocol,
    baseUrl: urlCheck.data,
    upstreamModelId: model,
    apiKey,
    allowPrivateHttp: parseBooleanFlag(env[`${prefix}_ALLOW_PRIVATE_HTTP`]),
    currency: parseCurrency(env[`${prefix}_CURRENCY`]),
    inputPricePerMillion: parseOptionalPrice(env[`${prefix}_INPUT_PRICE_PER_MILLION`]),
    outputPricePerMillion: parseOptionalPrice(env[`${prefix}_OUTPUT_PRICE_PER_MILLION`]),
    cacheReadPricePerMillion: parseOptionalPrice(env[`${prefix}_CACHE_READ_PRICE_PER_MILLION`]),
    cacheWritePricePerMillion: parseOptionalPrice(env[`${prefix}_CACHE_WRITE_PRICE_PER_MILLION`]),
  };
}

/**
 * Evaluates whether real-provider outbound requests are strictly authorized.
 *
 * Security invariants:
 * - Never reads ambient keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, etc.)
 * - Never reads platform DB URLs or `MODEL_SECRET_KEY`
 * - Requires both `ABI_REAL_AI_EVAL_ENABLED=true` and `ABI_REAL_AI_EVAL_AUTHORIZED=true`
 * - Requires explicit call, output token, and cost bounds within hard caps
 */
export function evaluateRealEvalAuthorization(
  env: Record<string, string | undefined>,
): RealEvalGuardDecision {
  const refusalReasons: string[] = [];

  if (!parseBooleanFlag(env.ABI_REAL_AI_EVAL_ENABLED)) {
    refusalReasons.push('Missing explicit opt-in: ABI_REAL_AI_EVAL_ENABLED=true');
  }
  if (!parseBooleanFlag(env.ABI_REAL_AI_EVAL_AUTHORIZED)) {
    refusalReasons.push('Missing required flag ABI_REAL_AI_EVAL_AUTHORIZED=true');
  }

  const maxCalls = parsePositiveInt(
    env.ABI_REAL_AI_MAX_CALLS,
    'ABI_REAL_AI_MAX_CALLS',
    HARD_CAP_MAX_CALLS,
    refusalReasons,
  );
  const maxOutputTokens = parsePositiveInt(
    env.ABI_REAL_AI_MAX_OUTPUT_TOKENS,
    'ABI_REAL_AI_MAX_OUTPUT_TOKENS',
    HARD_CAP_MAX_OUTPUT_TOKENS,
    refusalReasons,
  );

  const rawMaxCost = env.ABI_REAL_AI_MAX_COST?.trim();
  let maxCost: string | null = null;
  if (!rawMaxCost) {
    refusalReasons.push('Missing required bound: ABI_REAL_AI_MAX_COST');
  } else if (parseDecimalToScaled(rawMaxCost) === null) {
    refusalReasons.push('Invalid decimal value for ABI_REAL_AI_MAX_COST');
  } else {
    maxCost = rawMaxCost;
  }

  let timeoutMs = HARD_CAP_TIMEOUT_MS;
  if (env.ABI_REAL_AI_TIMEOUT_MS?.trim()) {
    const parsedTimeout = parsePositiveInt(
      env.ABI_REAL_AI_TIMEOUT_MS,
      'ABI_REAL_AI_TIMEOUT_MS',
      HARD_CAP_TIMEOUT_MS,
      refusalReasons,
    );
    if (parsedTimeout !== null) {
      timeoutMs = parsedTimeout;
    }
  }

  const targets: Partial<Record<ModelProviderProtocol, RealProtocolTargetConfig>> = {};
  const missingProtocols: ModelProviderProtocol[] = [];

  const openaiTarget = parseProtocolTarget(
    env,
    'openai_chat_completions',
    'ABI_REAL_AI_OPENAI',
    refusalReasons,
  );
  if (openaiTarget) {
    targets.openai_chat_completions = openaiTarget;
  } else {
    missingProtocols.push('openai_chat_completions');
  }

  const anthropicTarget = parseProtocolTarget(
    env,
    'anthropic_messages',
    'ABI_REAL_AI_ANTHROPIC',
    refusalReasons,
  );
  if (anthropicTarget) {
    targets.anthropic_messages = anthropicTarget;
  } else {
    missingProtocols.push('anthropic_messages');
  }

  if (refusalReasons.length > 0) {
    return {
      allowed: false,
      status: 'refused',
      refusalReasons,
      bounds: null,
      targets: {},
      missingProtocols: [...ALL_EVAL_PROTOCOLS],
    };
  }

  if (Object.keys(targets).length === 0) {
    return {
      allowed: false,
      status: 'unverified',
      refusalReasons: [UNVERIFIED_MISSING_ENDPOINT_LABEL],
      bounds: {
        maxCalls: maxCalls!,
        maxOutputTokens: maxOutputTokens!,
        maxCost: maxCost!,
        timeoutMs,
      },
      targets: {},
      missingProtocols,
    };
  }

  return {
    allowed: true,
    status: 'allowed',
    refusalReasons: [],
    bounds: {
      maxCalls: maxCalls!,
      maxOutputTokens: maxOutputTokens!,
      maxCost: maxCost!,
      timeoutMs,
    },
    targets,
    missingProtocols,
  };
}

export class RealEvalBudgetTracker {
  private callsUsed = 0;
  private knownCostScaled = 0n;
  private readonly maxCostScaled: bigint;
  private readonly maxCalls: number;
  private costComplete = true;

  constructor(bounds: RealEvalBoundsConfig) {
    this.maxCalls = bounds.maxCalls;
    this.maxCostScaled = parseDecimalToScaled(bounds.maxCost) ?? 0n;
  }

  canDispatch(): { allowed: boolean; reason: 'MAX_CALLS_EXCEEDED' | 'MAX_COST_EXCEEDED' | null } {
    if (this.callsUsed >= this.maxCalls) {
      return { allowed: false, reason: 'MAX_CALLS_EXCEEDED' };
    }
    if (this.knownCostScaled >= this.maxCostScaled && this.maxCostScaled > 0n) {
      return { allowed: false, reason: 'MAX_COST_EXCEEDED' };
    }
    return { allowed: true, reason: null };
  }

  recordCall(estimatedCost: string | null): void {
    this.callsUsed += 1;
    if (estimatedCost === null) {
      this.costComplete = false;
      return;
    }
    const scaled = parseDecimalToScaled(estimatedCost);
    if (scaled === null) {
      this.costComplete = false;
      return;
    }
    this.knownCostScaled += scaled;
  }

  getCallsUsed(): number {
    return this.callsUsed;
  }

  getKnownCost(): string | null {
    return this.knownCostScaled === 0n && !this.costComplete
      ? null
      : formatScaled(this.knownCostScaled);
  }

  isCostComplete(): boolean {
    return this.costComplete;
  }
}

export function extractSafeEndpointHost(baseUrl: string | null): string | null {
  if (!baseUrl) return null;
  try {
    const parsed = new URL(baseUrl);
    return parsed.host || null;
  } catch {
    return null;
  }
}
