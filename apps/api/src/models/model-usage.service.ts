import type { CurrencyCostSummary, ModelCurrency, ModelProviderProtocol } from '@abi/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';

export type ModelUsagePurpose = 'capability_probe' | 'chat' | 'semantic_suggestion';
export type ModelUsageStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'unknown';

export interface RecordModelUsageStartInput {
  readonly purpose: ModelUsagePurpose;
  readonly modelId: string;
  readonly providerId: string;
  readonly actorUserId: string | null;
  readonly providerConfigVersion: number;
  readonly modelConfigVersion: number;
  readonly modelDisplayName: string;
  readonly upstreamModelId: string;
  readonly protocol: ModelProviderProtocol;
  readonly probeId?: string | null;
  readonly taskId?: string | null;
  readonly attemptNumber: number;
  readonly currency: ModelCurrency;
  readonly inputPricePerMillion: string | null;
  readonly outputPricePerMillion: string | null;
  readonly cacheReadPricePerMillion: string | null;
  readonly cacheWritePricePerMillion: string | null;
}

export interface RecordModelUsageFinishInput {
  readonly status: Exclude<ModelUsageStatus, 'pending'>;
  readonly usageAvailable: boolean;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly inputPricePerMillion: string | null;
  readonly outputPricePerMillion: string | null;
  readonly cacheReadPricePerMillion: string | null;
  readonly cacheWritePricePerMillion: string | null;
  readonly durationMs: number;
  readonly errorCode: string | null;
}

/**
 * Computes estimated cost strictly from verified token counts and explicit unit prices.
 * Returns null if usage is missing or any non-zero token bucket lacks an explicit price.
 * Uses integer micro-units (1e-6 per million tokens = 1e-12 scaling) to avoid float drift.
 */
export function calculateEstimatedModelCost(input: {
  readonly usageAvailable: boolean;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly inputPricePerMillion: string | null;
  readonly outputPricePerMillion: string | null;
  readonly cacheReadPricePerMillion: string | null;
  readonly cacheWritePricePerMillion: string | null;
}): string | null {
  if (!input.usageAvailable) {
    return null;
  }

  const parseMicros = (price: string | null): bigint | null => {
    if (price === null || price === undefined) return null;
    const trimmed = price.trim();
    if (!/^\d+(?:\.\d{1,6})?$/.test(trimmed)) return null;
    const [whole = '0', frac = ''] = trimmed.split('.');
    return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  };

  const buckets: Array<{ tokens: number | null; price: string | null }> = [
    { tokens: input.inputTokens, price: input.inputPricePerMillion },
    { tokens: input.outputTokens, price: input.outputPricePerMillion },
    { tokens: input.cacheReadTokens, price: input.cacheReadPricePerMillion },
    { tokens: input.cacheWriteTokens, price: input.cacheWritePricePerMillion },
  ];

  // Cost in 1e-12 currency units (tokens * priceMicros / 1e6).
  let totalPico = 0n;
  let hasAnyKnownBucket = false;

  for (const bucket of buckets) {
    if (bucket.tokens === null || bucket.tokens === undefined) {
      continue;
    }
    if (bucket.tokens === 0) {
      hasAnyKnownBucket = true;
      continue;
    }
    const priceMicros = parseMicros(bucket.price);
    if (priceMicros === null) {
      return null;
    }
    totalPico += BigInt(bucket.tokens) * priceMicros;
    hasAnyKnownBucket = true;
  }

  if (!hasAnyKnownBucket) {
    return null;
  }

  // Convert 1e-12 to 1e-8 (NUMERIC(18,8)) rounding half up.
  const rounded = (totalPico + 5_000n) / 10_000n;
  return formatScale8(rounded);
}

const SCALE_8 = 100_000_000n;

function parseScale8(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d{1,8})?$/.test(trimmed)) return null;
  const [whole = '0', frac = ''] = trimmed.split('.');
  return BigInt(whole) * SCALE_8 + BigInt(frac.padEnd(8, '0'));
}

function formatScale8(value: bigint): string {
  const whole = value / SCALE_8;
  const frac = (value % SCALE_8).toString().padStart(8, '0');
  return `${whole}.${frac}`;
}

/**
 * Sums exact decimal cost strings (up to 8 fractional digits) for a single currency.
 * Returns null if the list is empty or if any entry has an unknown (null/invalid) cost.
 */
export function addExactDecimalCosts(costs: readonly (string | null)[]): string | null {
  if (costs.length === 0) return null;
  let total = 0n;
  for (const cost of costs) {
    if (cost === null) return null;
    const parsed = parseScale8(cost);
    if (parsed === null) return null;
    total += parsed;
  }
  return formatScale8(total);
}

/**
 * Aggregates model invocation costs per currency (CNY, USD separately; never FX-converted).
 * Strictly distinguishes explicit zero, unknown, and partially known totals.
 */
export function summarizeModelCostsByCurrency(
  records: readonly { readonly currency: ModelCurrency; readonly estimatedCost: string | null }[],
): CurrencyCostSummary[] {
  const order: ModelCurrency[] = ['CNY', 'USD'];
  const buckets = new Map<
    ModelCurrency,
    { totalCalls: number; knownCostCalls: number; unknownCostCalls: number; knownSum: bigint }
  >();

  for (const record of records) {
    let bucket = buckets.get(record.currency);
    if (!bucket) {
      bucket = { totalCalls: 0, knownCostCalls: 0, unknownCostCalls: 0, knownSum: 0n };
      buckets.set(record.currency, bucket);
    }
    bucket.totalCalls += 1;
    const parsed = record.estimatedCost !== null ? parseScale8(record.estimatedCost) : null;
    if (parsed === null) {
      bucket.unknownCostCalls += 1;
    } else {
      bucket.knownCostCalls += 1;
      bucket.knownSum += parsed;
    }
  }

  const summaries: CurrencyCostSummary[] = [];
  for (const currency of order) {
    const bucket = buckets.get(currency);
    if (!bucket) continue;
    const completeness =
      bucket.knownCostCalls === 0
        ? 'unknown'
        : bucket.unknownCostCalls === 0
          ? 'complete'
          : 'partial';
    const knownCost = bucket.knownCostCalls > 0 ? formatScale8(bucket.knownSum) : null;
    summaries.push({
      currency,
      totalCalls: bucket.totalCalls,
      knownCostCalls: bucket.knownCostCalls,
      unknownCostCalls: bucket.unknownCostCalls,
      completeness,
      knownCost,
      totalCost: completeness === 'complete' ? knownCost : null,
    });
  }
  return summaries;
}

@Injectable()
export class ModelUsageService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
  ) {}

  async recordCallStart(
    input: RecordModelUsageStartInput,
    manager?: EntityManager,
  ): Promise<string> {
    const rows = await this.db.query<{ id: string }>(
      `INSERT INTO abi_model_usage (
         purpose, model_id, provider_id, actor_user_id,
         provider_config_version, model_config_version,
         model_display_name, upstream_model_id, protocol,
         probe_id, task_id, attempt_number, status,
         currency, input_price_per_million, output_price_per_million,
         cache_read_price_per_million, cache_write_price_per_million
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending', $13, $14, $15, $16, $17)
       RETURNING id`,
      [
        input.purpose,
        input.modelId,
        input.providerId,
        input.actorUserId,
        input.providerConfigVersion,
        input.modelConfigVersion,
        input.modelDisplayName,
        input.upstreamModelId,
        input.protocol,
        input.probeId ?? null,
        input.taskId ?? null,
        input.attemptNumber,
        input.currency,
        input.inputPricePerMillion,
        input.outputPricePerMillion,
        input.cacheReadPricePerMillion,
        input.cacheWritePricePerMillion,
      ],
      manager,
    );
    return rows[0]!.id;
  }

  async recordCallFinish(
    usageId: string,
    input: RecordModelUsageFinishInput,
    manager?: EntityManager,
  ): Promise<void> {
    const estimatedCost = calculateEstimatedModelCost({
      usageAvailable: input.usageAvailable,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cacheReadTokens: input.cacheReadTokens,
      cacheWriteTokens: input.cacheWriteTokens,
      inputPricePerMillion: input.inputPricePerMillion,
      outputPricePerMillion: input.outputPricePerMillion,
      cacheReadPricePerMillion: input.cacheReadPricePerMillion,
      cacheWritePricePerMillion: input.cacheWritePricePerMillion,
    });

    const sanitizedErrorCode = input.errorCode ? input.errorCode.slice(0, 64) : null;

    await this.db.query(
      `UPDATE abi_model_usage
       SET status = $2,
           usage_available = $3,
           input_tokens = $4,
           output_tokens = $5,
           cache_read_tokens = $6,
           cache_write_tokens = $7,
           estimated_cost = $8,
           finished_at = now(),
           duration_ms = $9,
           error_code = $10
       WHERE id = $1`,
      [
        usageId,
        input.status,
        input.usageAvailable,
        input.inputTokens,
        input.outputTokens,
        input.cacheReadTokens,
        input.cacheWriteTokens,
        estimatedCost,
        Math.max(0, Math.round(input.durationMs)),
        sanitizedErrorCode,
      ],
      manager,
    );
  }
}
