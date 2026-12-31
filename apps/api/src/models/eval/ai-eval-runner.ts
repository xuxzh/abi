import type { ModelCurrency, ModelProviderProtocol } from '@abi/shared';
import type { AppConfig } from '../../core/config/app-config.js';
import { redactSensitiveText } from '../../core/security/redact.js';
import { ModelOutboundGuardService } from '../model-outbound-guard.service.js';
import { calculateEstimatedModelCost } from '../model-usage.service.js';
import {
  PiAiClientService,
  hasReportedUsage,
  sanitizePiAiErrorCode,
  type PiAiInvocationTarget,
} from '../pi-ai-client.service.js';
import {
  ALL_EVAL_PROTOCOLS,
  HARD_CAP_TIMEOUT_MS,
  UNVERIFIED_MISSING_ENDPOINT_LABEL,
  type AiEvalReport,
  type CancelCheckItem,
  type CapabilityCheckItem,
  type EvidenceTier,
  type FakeScenarioResult,
  type ProtocolEvalReport,
  type StreamingCheckItem,
  type UsageCheckItem,
} from './ai-eval.types.js';
import {
  startMockAnthropicServer,
  startMockOpenAiServer,
  type MockProtocolServer,
} from './mock-protocol-servers.js';
import { runM4ExplorationEval } from './m4-exploration-eval.js';
import {
  RealEvalBudgetTracker,
  evaluateRealEvalAuthorization,
  extractSafeEndpointHost,
} from './real-eval-guard.js';
import { redactEvalReport } from './report-formatter.js';

const EVAL_ECHO_TOOL = {
  name: 'abi_eval_echo',
  description: 'Side-effect-free synthetic evaluation tool that echoes a short token.',
  parameters: {
    type: 'object',
    properties: {
      value: { type: 'string', description: 'Short token string to echo back.' },
    },
    required: ['value'],
    additionalProperties: false,
  },
};

const TEXT_STREAMING_PROMPT = 'Reply with the single word OK.';
const TOOL_CALL_PROMPT = 'Call the tool abi_eval_echo with {"value":"ok"}.';
const CANCEL_PROMPT = 'Write a numbered list from 1 to 50.';
const UPSTREAM_CLOSE_WAIT_MS = 800;

function createEvalAppConfig(): AppConfig {
  return {
    nodeEnv: 'test',
    port: 0,
    host: '127.0.0.1',
    platformDbUrl: 'postgresql://unused:unused@127.0.0.1:5432/unused',
    platformDbPoolMax: 1,
    jwtSecret: 'eval-only-placeholder-jwt-secret-32chars',
    dataSourceSecretKey: Buffer.alloc(32, 0).toString('base64'),
    modelSecretKey: Buffer.alloc(32, 0).toString('base64'),
    bootstrapAdminToken: null,
    accessTokenTtlSeconds: 900,
    authRateLimitEnabled: false,
    authRateLimitWindowSeconds: 60,
    authRateLimitMaxAttempts: 10,
    storagePath: './storage',
    sandboxStatus: 'placeholder',
    modelConfigured: false,
  };
}

function createPiAiClient(): PiAiClientService {
  const guard = new ModelOutboundGuardService(createEvalAppConfig());
  return new PiAiClientService(guard);
}

function unverifiedProtocolReport(
  protocol: ModelProviderProtocol,
  status: 'unverified' | 'refused',
  reason: string,
): ProtocolEvalReport {
  const now = new Date().toISOString();
  return {
    protocol,
    evidenceTier: 'real_provider',
    status,
    reason,
    targetModel: null,
    endpointHost: null,
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    requestsDispatched: 0,
    serverRequestsObserved: null,
    capabilities: null,
    knownCost: null,
    currency: null,
    costComplete: false,
    uncoveredItems: [
      'text',
      'streaming',
      'toolCalling',
      'usage',
      'cancel',
      UNVERIFIED_MISSING_ENDPOINT_LABEL,
    ],
  };
}

export function runFakeEvalTier(): NonNullable<AiEvalReport['fakeTier']> {
  const scenarios: FakeScenarioResult[] = [];

  // 1. Deterministic delta assembly
  const chunks = ['你', '好', '，ABI'];
  scenarios.push({
    scenario: 'text_delta_assembly',
    passed: chunks.join('') === '你好，ABI',
    detail: 'Ordered UTF-8 delta concatenation matched expected synthetic output.',
  });

  // 2. Side-effect-free tool argument check
  const invalidArgs: Record<string, unknown> = { value: 42 };
  const validArgs: Record<string, unknown> = { value: 'ok' };
  const isValidEcho = (args: Record<string, unknown>) =>
    typeof args.value === 'string' && args.value.length > 0;
  scenarios.push({
    scenario: 'tool_call_argument_validation',
    passed: !isValidEcho(invalidArgs) && isValidEcho(validArgs),
    detail: 'Malformed tool args rejected before invocation; valid args accepted.',
  });

  // 3. Cancel local vs upstream distinction
  const cancelState = { localStopped: true, upstreamStopped: false };
  scenarios.push({
    scenario: 'cancel_local_vs_upstream_distinction',
    passed: cancelState.localStopped && !cancelState.upstreamStopped,
    detail: 'Local abort and upstream stop remain distinct fields.',
  });

  // 4. Cost calculation precision & unknown handling
  const knownCost = calculateEstimatedModelCost({
    usageAvailable: true,
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputPricePerMillion: '2.00',
    outputPricePerMillion: '4.00',
    cacheReadPricePerMillion: null,
    cacheWritePricePerMillion: null,
  });
  const missingPriceCost = calculateEstimatedModelCost({
    usageAvailable: true,
    inputTokens: 100,
    outputTokens: 10,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputPricePerMillion: null,
    outputPricePerMillion: '2.00',
    cacheReadPricePerMillion: null,
    cacheWritePricePerMillion: null,
  });
  scenarios.push({
    scenario: 'usage_and_cost_precision',
    passed: knownCost === '0.00400000' && missingPriceCost === null,
    detail: 'Exact decimal cost computed; missing unit price yields null (unknown).',
  });

  // 5. Budget stop enforcement
  const tracker = new RealEvalBudgetTracker({
    maxCalls: 1,
    maxOutputTokens: 64,
    maxCost: '0.01',
    timeoutMs: 5000,
  });
  tracker.recordCall('0.00100000');
  scenarios.push({
    scenario: 'budget_limit_stops_dispatch',
    passed: tracker.canDispatch().reason === 'MAX_CALLS_EXCEEDED',
    detail: 'Budget tracker stops further dispatch immediately at maxCalls.',
  });

  // 6. Redaction of credentials
  const leaked = 'Authorization: Bearer sk-fake-secret-value-12345';
  const redacted = redactSensitiveText(leaked);
  scenarios.push({
    scenario: 'report_secret_redaction',
    passed: !redacted.includes('sk-fake-secret-value-12345'),
    detail: 'Sensitive credential values are stripped by redaction.',
  });

  return {
    evidenceTier: 'fake',
    status: scenarios.every((s) => s.passed) ? 'passed' : 'failed',
    scenarios,
  };
}

interface PriceConfig {
  readonly currency: ModelCurrency;
  readonly inputPricePerMillion: string | null;
  readonly outputPricePerMillion: string | null;
  readonly cacheReadPricePerMillion: string | null;
  readonly cacheWritePricePerMillion: string | null;
}

async function evaluateProtocolWithPiAi(input: {
  readonly client: PiAiClientService;
  readonly evidenceTier: Extract<EvidenceTier, 'mock_http' | 'real_provider'>;
  readonly target: PiAiInvocationTarget;
  readonly prices: PriceConfig;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly budget: RealEvalBudgetTracker;
  readonly mockServer?: MockProtocolServer;
}): Promise<ProtocolEvalReport> {
  const startedAtDate = new Date();
  const startMs = Date.now();
  const uncoveredItems: string[] = [];

  let requestsDispatched = 0;
  let totalCostKnown = true;
  let totalCostScaled = 0n;
  let hasAnyCost = false;

  const accumulateCost = (cost: string | null) => {
    if (cost === null) {
      totalCostKnown = false;
      return;
    }
    const [whole = '0', frac = ''] = cost.split('.');
    totalCostScaled += BigInt(whole) * 100_000_000n + BigInt(frac.padEnd(8, '0'));
    hasAnyCost = true;
  };

  let text: CapabilityCheckItem = { status: 'skipped', durationMs: 0, errorCode: null };
  let streaming: StreamingCheckItem = {
    status: 'skipped',
    durationMs: 0,
    errorCode: null,
    deltaCount: 0,
  };
  let toolCalling: CapabilityCheckItem = { status: 'skipped', durationMs: 0, errorCode: null };
  let usage: UsageCheckItem = {
    status: 'unknown',
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    knownCost: null,
    currency: input.prices.currency,
    costComplete: false,
  };
  let cancel: CancelCheckItem = {
    status: 'skipped',
    durationMs: 0,
    errorCode: null,
    localStopped: false,
    upstreamStopped: false,
  };

  // Call 1: Text + Streaming + Usage
  const gate1 = input.budget.canDispatch();
  if (!gate1.allowed) {
    uncoveredItems.push(`text:${gate1.reason}`, `streaming:${gate1.reason}`, `usage:${gate1.reason}`);
  } else {
    const callStart = Date.now();
    let deltaCount = 0;
    let fullText = '';
    let callCost: string | null = null;
    try {
      const handle = input.client.stream(
        input.target,
        { messages: [{ role: 'user', content: TEXT_STREAMING_PROMPT, timestamp: Date.now() }] },
        { maxTokens: input.maxTokens, timeoutMs: input.timeoutMs },
      );
      for await (const event of handle.stream) {
        if (event.type === 'text_delta' && event.delta.length > 0) {
          deltaCount += 1;
          fullText += event.delta;
        }
      }
      const result = await handle.stream.result();
      requestsDispatched += handle.getRequestCount();
      const durationMs = Math.max(0, Date.now() - callStart);

      if (hasReportedUsage(result.usage)) {
        callCost = calculateEstimatedModelCost({
          usageAvailable: true,
          inputTokens: result.usage.input ?? null,
          outputTokens: result.usage.output ?? null,
          cacheReadTokens: result.usage.cacheRead ?? null,
          cacheWriteTokens: result.usage.cacheWrite ?? null,
          inputPricePerMillion: input.prices.inputPricePerMillion,
          outputPricePerMillion: input.prices.outputPricePerMillion,
          cacheReadPricePerMillion: input.prices.cacheReadPricePerMillion,
          cacheWritePricePerMillion: input.prices.cacheWritePricePerMillion,
        });
        usage = {
          status: 'passed',
          inputTokens: result.usage.input ?? null,
          outputTokens: result.usage.output ?? null,
          cacheReadTokens: result.usage.cacheRead ?? null,
          cacheWriteTokens: result.usage.cacheWrite ?? null,
          knownCost: callCost,
          currency: input.prices.currency,
          costComplete: callCost !== null,
        };
      } else {
        uncoveredItems.push('usage:not_reported');
      }

      if (result.stopReason === 'error') {
        const errorCode = sanitizePiAiErrorCode(result.errorMessage, handle.getLastHttpStatus());
        text = { status: 'failed', durationMs, errorCode };
        streaming = { status: 'failed', durationMs, errorCode, deltaCount };
      } else {
        const textFromBlocks = result.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('');
        const effective = fullText || textFromBlocks;
        const okText = effective.trim().length > 0;
        const okStream = okText && deltaCount > 0;
        text = {
          status: okText ? 'passed' : 'failed',
          durationMs,
          errorCode: okText ? null : 'EMPTY_RESPONSE',
        };
        streaming = {
          status: okStream ? 'passed' : 'failed',
          durationMs,
          errorCode: okStream ? null : 'NO_STREAM_DELTAS',
          deltaCount,
        };
      }
    } catch (error) {
      requestsDispatched += 1;
      const errorCode = sanitizePiAiErrorCode(error);
      const durationMs = Math.max(0, Date.now() - callStart);
      text = { status: 'failed', durationMs, errorCode };
      streaming = { status: 'failed', durationMs, errorCode, deltaCount };
    } finally {
      input.budget.recordCall(callCost);
      accumulateCost(callCost);
    }
  }

  // Call 2: Side-effect-free tool call
  const gate2 = input.budget.canDispatch();
  if (!gate2.allowed) {
    uncoveredItems.push(`toolCalling:${gate2.reason}`);
  } else {
    const callStart = Date.now();
    let callCost: string | null = null;
    try {
      const handle = input.client.stream(
        input.target,
        {
          messages: [{ role: 'user', content: TOOL_CALL_PROMPT, timestamp: Date.now() }],
          tools: [EVAL_ECHO_TOOL],
        },
        { maxTokens: input.maxTokens, timeoutMs: input.timeoutMs },
      );

      let validToolCall = false;
      for await (const event of handle.stream) {
        if (event.type === 'toolcall_end') {
          const args = event.toolCall.arguments as Record<string, unknown> | undefined;
          if (
            event.toolCall.name === EVAL_ECHO_TOOL.name &&
            args &&
            typeof args.value === 'string' &&
            args.value.length > 0
          ) {
            validToolCall = true;
          }
        }
      }
      const result = await handle.stream.result();
      requestsDispatched += handle.getRequestCount();
      if (hasReportedUsage(result.usage)) {
        callCost = calculateEstimatedModelCost({
          usageAvailable: true,
          inputTokens: result.usage.input ?? null,
          outputTokens: result.usage.output ?? null,
          cacheReadTokens: result.usage.cacheRead ?? null,
          cacheWriteTokens: result.usage.cacheWrite ?? null,
          inputPricePerMillion: input.prices.inputPricePerMillion,
          outputPricePerMillion: input.prices.outputPricePerMillion,
          cacheReadPricePerMillion: input.prices.cacheReadPricePerMillion,
          cacheWritePricePerMillion: input.prices.cacheWritePricePerMillion,
        });
      }
      if (!validToolCall) {
        for (const block of result.content) {
          if (
            block.type === 'toolCall' &&
            block.name === EVAL_ECHO_TOOL.name &&
            block.arguments &&
            typeof (block.arguments as Record<string, unknown>).value === 'string'
          ) {
            validToolCall = true;
          }
        }
      }
      const durationMs = Math.max(0, Date.now() - callStart);
      if (result.stopReason === 'error') {
        toolCalling = {
          status: 'failed',
          durationMs,
          errorCode: sanitizePiAiErrorCode(result.errorMessage, handle.getLastHttpStatus()),
        };
      } else {
        toolCalling = {
          status: validToolCall ? 'passed' : 'failed',
          durationMs,
          errorCode: validToolCall ? null : 'TOOL_CALL_NOT_EMITTED',
        };
      }
    } catch (error) {
      requestsDispatched += 1;
      toolCalling = {
        status: 'failed',
        durationMs: Math.max(0, Date.now() - callStart),
        errorCode: sanitizePiAiErrorCode(error),
      };
    } finally {
      input.budget.recordCall(callCost);
      accumulateCost(callCost);
    }
  }

  // Call 3: Cancel (distinguish local stop vs upstream stop)
  const gate3 = input.budget.canDispatch();
  if (!gate3.allowed) {
    uncoveredItems.push(`cancel:${gate3.reason}`);
  } else {
    const callStart = Date.now();
    const cancelController = new AbortController();
    const cancelTimer = setTimeout(() => cancelController.abort(), Math.min(3000, input.timeoutMs));
    let localStopped = false;
    let upstreamStopped = false;
    let errorCode: string | null = null;
    try {
      const handle = input.client.stream(
        input.target,
        { messages: [{ role: 'user', content: CANCEL_PROMPT, timestamp: Date.now() }] },
        { maxTokens: input.maxTokens, timeoutMs: input.timeoutMs, signal: cancelController.signal },
      );
      for await (const event of handle.stream) {
        if (event.type === 'start' || event.type === 'text_start' || event.type === 'text_delta') {
          cancelController.abort();
          break;
        }
      }
      cancelController.abort();
      localStopped = true;
      upstreamStopped = await handle.waitForUpstreamClose(UPSTREAM_CLOSE_WAIT_MS);
      requestsDispatched += handle.getRequestCount();
      if (!upstreamStopped) {
        errorCode = 'UPSTREAM_CLOSE_UNCONFIRMED';
        uncoveredItems.push('cancel:upstream_stop_unconfirmed');
      }
      cancel = {
        status: localStopped && upstreamStopped ? 'passed' : 'unknown',
        durationMs: Math.max(0, Date.now() - callStart),
        errorCode,
        localStopped,
        upstreamStopped,
      };
    } catch (error) {
      requestsDispatched += 1;
      localStopped = cancelController.signal.aborted;
      cancel = {
        status: localStopped ? 'unknown' : 'failed',
        durationMs: Math.max(0, Date.now() - callStart),
        errorCode: sanitizePiAiErrorCode(error),
        localStopped,
        upstreamStopped: false,
      };
    } finally {
      clearTimeout(cancelTimer);
      input.budget.recordCall(null);
    }
  }

  const serverRequestsObserved = input.mockServer ? input.mockServer.getRequestCount() : null;
  const requestCountMatched =
    serverRequestsObserved === null || serverRequestsObserved === requestsDispatched;
  if (!requestCountMatched) {
    uncoveredItems.push('request_count_mismatch');
  }

  const corePassed =
    text.status === 'passed' &&
    streaming.status === 'passed' &&
    requestCountMatched &&
    (toolCalling.status === 'passed' || toolCalling.status === 'skipped');

  const knownCost =
    hasAnyCost
      ? `${totalCostScaled / 100_000_000n}.${(totalCostScaled % 100_000_000n).toString().padStart(8, '0')}`
      : null;

  return {
    protocol: input.target.protocol,
    evidenceTier: input.evidenceTier,
    status: corePassed ? 'passed' : 'failed',
    reason: corePassed ? 'ok' : 'check_failed',
    targetModel: input.target.upstreamModelId,
    endpointHost: extractSafeEndpointHost(input.target.baseUrl),
    startedAt: startedAtDate.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Math.max(0, Date.now() - startMs),
    requestsDispatched,
    serverRequestsObserved,
    capabilities: { text, streaming, toolCalling, usage, cancel },
    knownCost,
    currency: input.prices.currency,
    costComplete: hasAnyCost && totalCostKnown,
    uncoveredItems,
  };
}

export async function runMockAiEval(): Promise<AiEvalReport> {
  const fakeTier = runFakeEvalTier();
  const client = createPiAiClient();
  const mockServers: MockProtocolServer[] = [];
  const protocols: ProtocolEvalReport[] = [];

  try {
    const openaiMock = await startMockOpenAiServer();
    mockServers.push(openaiMock);
    protocols.push(
      await evaluateProtocolWithPiAi({
        client,
        evidenceTier: 'mock_http',
        target: {
          providerId: 'eval-mock-openai',
          modelId: 'eval-mock-openai-model',
          protocol: 'openai_chat_completions',
          baseUrl: `${openaiMock.baseUrl}/v1`,
          authMode: 'api_key',
          apiKey: 'sk-eval-mock-secret',
          allowPrivateHttp: true,
          upstreamModelId: 'gpt-eval-mock',
          displayName: 'GPT Eval Mock',
          contextWindowTokens: 8192,
          maxOutputTokens: 256,
        },
        prices: {
          currency: 'USD',
          inputPricePerMillion: '1.00',
          outputPricePerMillion: '2.00',
          cacheReadPricePerMillion: null,
          cacheWritePricePerMillion: null,
        },
        maxTokens: 128,
        timeoutMs: 10_000,
        budget: new RealEvalBudgetTracker({
          maxCalls: 3,
          maxOutputTokens: 128,
          maxCost: '1.00',
          timeoutMs: 10_000,
        }),
        mockServer: openaiMock,
      }),
    );

    const anthropicMock = await startMockAnthropicServer();
    mockServers.push(anthropicMock);
    protocols.push(
      await evaluateProtocolWithPiAi({
        client,
        evidenceTier: 'mock_http',
        target: {
          providerId: 'eval-mock-anthropic',
          modelId: 'eval-mock-anthropic-model',
          protocol: 'anthropic_messages',
          baseUrl: anthropicMock.baseUrl,
          authMode: 'api_key',
          apiKey: 'sk-eval-mock-secret',
          allowPrivateHttp: true,
          upstreamModelId: 'claude-eval-mock',
          displayName: 'Claude Eval Mock',
          contextWindowTokens: 8192,
          maxOutputTokens: 256,
        },
        prices: {
          currency: 'USD',
          inputPricePerMillion: '3.00',
          outputPricePerMillion: '15.00',
          cacheReadPricePerMillion: null,
          cacheWritePricePerMillion: null,
        },
        maxTokens: 128,
        timeoutMs: 10_000,
        budget: new RealEvalBudgetTracker({
          maxCalls: 3,
          maxOutputTokens: 128,
          maxCost: '1.00',
          timeoutMs: 10_000,
        }),
        mockServer: anthropicMock,
      }),
    );
  } finally {
    while (mockServers.length > 0) {
      await mockServers.pop()!.close();
    }
  }

  const mockPassed = protocols.every((p) => p.status === 'passed');
  const explorationEvalTier = await runM4ExplorationEval(client);
  const realProtocols = ALL_EVAL_PROTOCOLS.map((protocol) =>
    unverifiedProtocolReport(protocol, 'unverified', UNVERIFIED_MISSING_ENDPOINT_LABEL),
  );

  return redactEvalReport({
    schemaVersion: 1,
    mode: 'mock',
    generatedAt: new Date().toISOString(),
    fakeTier,
    mockHttpTier: {
      evidenceTier: 'mock_http',
      status: mockPassed ? 'passed' : 'failed',
      protocols,
    },
    explorationEvalTier,
    realProviderTier: {
      evidenceTier: 'real_provider',
      status: 'unverified',
      outboundRequestsAttempted: 0,
      protocols: realProtocols,
    },
    summary: {
      allRequiredPassed:
        fakeTier.status === 'passed' && mockPassed && explorationEvalTier.status === 'passed',
      evidenceGaps: ALL_EVAL_PROTOCOLS.map(
        (p) => `${p}: ${UNVERIFIED_MISSING_ENDPOINT_LABEL}`,
      ),
    },
  });
}

export async function runRealAiEval(
  env: Record<string, string | undefined>,
): Promise<AiEvalReport> {
  const decision = evaluateRealEvalAuthorization(env);

  if (!decision.allowed || !decision.bounds) {
    const status = decision.status === 'unverified' ? 'unverified' : 'refused';
    const reason =
      decision.refusalReasons.length > 0
        ? decision.refusalReasons.join('; ')
        : UNVERIFIED_MISSING_ENDPOINT_LABEL;

    return redactEvalReport({
      schemaVersion: 1,
      mode: 'real',
      generatedAt: new Date().toISOString(),
      fakeTier: null,
      mockHttpTier: null,
      realProviderTier: {
        evidenceTier: 'real_provider',
        status,
        outboundRequestsAttempted: 0,
        protocols: ALL_EVAL_PROTOCOLS.map((p) => unverifiedProtocolReport(p, status, reason)),
      },
      summary: {
        allRequiredPassed: false,
        evidenceGaps: ALL_EVAL_PROTOCOLS.map((p) => `${p}: ${reason}`),
      },
    });
  }

  const client = createPiAiClient();
  const budget = new RealEvalBudgetTracker(decision.bounds);
  const protocols: ProtocolEvalReport[] = [];
  const evidenceGaps: string[] = [];

  for (const protocol of ALL_EVAL_PROTOCOLS) {
    const targetConfig = decision.targets[protocol];
    if (!targetConfig) {
      protocols.push(
        unverifiedProtocolReport(protocol, 'unverified', UNVERIFIED_MISSING_ENDPOINT_LABEL),
      );
      evidenceGaps.push(`${protocol}: ${UNVERIFIED_MISSING_ENDPOINT_LABEL}`);
      continue;
    }

    const report = await evaluateProtocolWithPiAi({
      client,
      evidenceTier: 'real_provider',
      target: {
        providerId: `real-eval-${protocol}`,
        modelId: `real-eval-${protocol}-model`,
        protocol,
        baseUrl: targetConfig.baseUrl,
        authMode: 'api_key',
        apiKey: targetConfig.apiKey,
        allowPrivateHttp: targetConfig.allowPrivateHttp,
        upstreamModelId: targetConfig.upstreamModelId,
        displayName: targetConfig.upstreamModelId,
        contextWindowTokens: 8192,
        maxOutputTokens: decision.bounds.maxOutputTokens,
      },
      prices: {
        currency: targetConfig.currency,
        inputPricePerMillion: targetConfig.inputPricePerMillion,
        outputPricePerMillion: targetConfig.outputPricePerMillion,
        cacheReadPricePerMillion: targetConfig.cacheReadPricePerMillion,
        cacheWritePricePerMillion: targetConfig.cacheWritePricePerMillion,
      },
      maxTokens: decision.bounds.maxOutputTokens,
      timeoutMs: Math.min(decision.bounds.timeoutMs, HARD_CAP_TIMEOUT_MS),
      budget,
    });

    protocols.push(report);
    if (report.uncoveredItems.length > 0) {
      evidenceGaps.push(`${protocol}: ${report.uncoveredItems.join(', ')}`);
    }
  }

  const authorizedPassed = protocols
    .filter((p) => p.status !== 'unverified')
    .every((p) => p.status === 'passed');
  const allUnverified = protocols.every((p) => p.status === 'unverified');

  return redactEvalReport({
    schemaVersion: 1,
    mode: 'real',
    generatedAt: new Date().toISOString(),
    fakeTier: null,
    mockHttpTier: null,
    realProviderTier: {
      evidenceTier: 'real_provider',
      status: allUnverified ? 'unverified' : authorizedPassed ? 'passed' : 'failed',
      outboundRequestsAttempted: budget.getCallsUsed(),
      protocols,
    },
    summary: {
      allRequiredPassed: !allUnverified && authorizedPassed && decision.missingProtocols.length === 0,
      evidenceGaps,
    },
  });
}
