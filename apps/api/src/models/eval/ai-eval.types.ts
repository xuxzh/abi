import type { ModelCurrency, ModelProviderProtocol } from '@abi/shared';

export type EvidenceTier = 'fake' | 'mock_http' | 'real_provider';

export type EvalCheckStatus = 'passed' | 'failed' | 'unknown' | 'skipped';

export type ProtocolEvalStatus = 'passed' | 'failed' | 'unverified' | 'refused';

export interface CapabilityCheckItem {
  readonly status: EvalCheckStatus;
  readonly durationMs: number;
  readonly errorCode: string | null;
}

export interface StreamingCheckItem extends CapabilityCheckItem {
  readonly deltaCount: number;
}

export interface UsageCheckItem {
  readonly status: EvalCheckStatus;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly knownCost: string | null;
  readonly currency: ModelCurrency | null;
  readonly costComplete: boolean;
}

export interface CancelCheckItem extends CapabilityCheckItem {
  readonly localStopped: boolean;
  readonly upstreamStopped: boolean;
}

export interface ProtocolCapabilitiesReport {
  readonly text: CapabilityCheckItem;
  readonly streaming: StreamingCheckItem;
  readonly toolCalling: CapabilityCheckItem;
  readonly usage: UsageCheckItem;
  readonly cancel: CancelCheckItem;
}

export interface ProtocolEvalReport {
  readonly protocol: ModelProviderProtocol;
  readonly evidenceTier: EvidenceTier;
  readonly status: ProtocolEvalStatus;
  readonly reason: string;
  readonly targetModel: string | null;
  readonly endpointHost: string | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly requestsDispatched: number;
  readonly serverRequestsObserved: number | null;
  readonly capabilities: ProtocolCapabilitiesReport | null;
  readonly knownCost: string | null;
  readonly currency: ModelCurrency | null;
  readonly costComplete: boolean;
  readonly uncoveredItems: readonly string[];
}

export interface FakeScenarioResult {
  readonly scenario: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface AiEvalReport {
  readonly schemaVersion: 1;
  readonly mode: 'mock' | 'real';
  readonly generatedAt: string;
  readonly fakeTier: {
    readonly evidenceTier: 'fake';
    readonly status: 'passed' | 'failed';
    readonly scenarios: readonly FakeScenarioResult[];
  } | null;
  readonly mockHttpTier: {
    readonly evidenceTier: 'mock_http';
    readonly status: 'passed' | 'failed';
    readonly protocols: readonly ProtocolEvalReport[];
  } | null;
  readonly explorationEvalTier?: {
    readonly evidenceTier: 'mock_http';
    readonly status: 'passed' | 'failed';
    readonly scenarios: readonly FakeScenarioResult[];
  } | null;
  readonly realProviderTier: {
    readonly evidenceTier: 'real_provider';
    readonly status: 'passed' | 'failed' | 'unverified' | 'refused';
    readonly outboundRequestsAttempted: number;
    readonly protocols: readonly ProtocolEvalReport[];
  };
  readonly summary: {
    readonly allRequiredPassed: boolean;
    readonly evidenceGaps: readonly string[];
  };
}

export interface RealProtocolTargetConfig {
  readonly protocol: ModelProviderProtocol;
  readonly baseUrl: string;
  readonly upstreamModelId: string;
  readonly apiKey: string;
  readonly allowPrivateHttp: boolean;
  readonly currency: ModelCurrency;
  readonly inputPricePerMillion: string | null;
  readonly outputPricePerMillion: string | null;
  readonly cacheReadPricePerMillion: string | null;
  readonly cacheWritePricePerMillion: string | null;
}

export interface RealEvalBoundsConfig {
  readonly maxCalls: number;
  readonly maxOutputTokens: number;
  readonly maxCost: string;
  readonly timeoutMs: number;
}

export interface RealEvalGuardDecision {
  readonly allowed: boolean;
  readonly status: 'allowed' | 'refused' | 'unverified';
  readonly refusalReasons: readonly string[];
  readonly bounds: RealEvalBoundsConfig | null;
  readonly targets: Readonly<Partial<Record<ModelProviderProtocol, RealProtocolTargetConfig>>>;
  readonly missingProtocols: readonly ModelProviderProtocol[];
}

export const ALL_EVAL_PROTOCOLS: readonly ModelProviderProtocol[] = [
  'openai_chat_completions',
  'anthropic_messages',
] as const;

export const UNVERIFIED_MISSING_ENDPOINT_LABEL = '未验证（缺授权端点）';

export const HARD_CAP_MAX_CALLS = 12;
export const HARD_CAP_MAX_OUTPUT_TOKENS = 256;
export const HARD_CAP_TIMEOUT_MS = 30_000;
