import { afterEach, describe, expect, it } from 'vitest';
import {
  ALL_EVAL_PROTOCOLS,
  UNVERIFIED_MISSING_ENDPOINT_LABEL,
} from './ai-eval.types.js';
import { runMockAiEval, runRealAiEval } from './ai-eval-runner.js';
import { startMockOpenAiServer } from './mock-protocol-servers.js';
import {
  RealEvalBudgetTracker,
  evaluateRealEvalAuthorization,
} from './real-eval-guard.js';
import { formatEvalReportMarkdown } from './report-formatter.js';

describe('real-eval-guard', () => {
  afterEach(() => {
    // nothing global mutated
  });

  it('refuses when only ambient provider env vars exist (never auto-runs)', () => {
    const decision = evaluateRealEvalAuthorization({
      OPENAI_API_KEY: 'sk-ambient-openai',
      OPENAI_BASE_URL: 'https://api.openai.com/v1',
      ANTHROPIC_API_KEY: 'sk-ambient-anthropic',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      MODEL_SECRET_KEY: Buffer.alloc(32, 1).toString('base64'),
    });

    expect(decision.allowed).toBe(false);
    expect(decision.status).toBe('refused');
    expect(decision.refusalReasons.length).toBeGreaterThan(0);
    expect(Object.keys(decision.targets)).toHaveLength(0);
    expect(decision.missingProtocols).toEqual([...ALL_EVAL_PROTOCOLS]);
  });

  it('refuses when enabled=true but authorized flag is missing', () => {
    const decision = evaluateRealEvalAuthorization({
      ABI_REAL_AI_EVAL_ENABLED: 'true',
      ABI_REAL_AI_OPENAI_BASE_URL: 'https://api.example.com/v1',
      ABI_REAL_AI_OPENAI_MODEL: 'gpt-eval',
      ABI_REAL_AI_OPENAI_API_KEY: 'sk-dedicated-key',
      ABI_REAL_AI_MAX_CALLS: '3',
      ABI_REAL_AI_MAX_OUTPUT_TOKENS: '128',
      ABI_REAL_AI_MAX_COST: '0.10',
    });

    expect(decision.allowed).toBe(false);
    expect(decision.status).toBe('refused');
    expect(decision.refusalReasons.some((r) => r.includes('ABI_REAL_AI_EVAL_AUTHORIZED'))).toBe(true);
  });

  it('refuses when call/output/cost bounds are missing or invalid', () => {
    const decision = evaluateRealEvalAuthorization({
      ABI_REAL_AI_EVAL_ENABLED: 'true',
      ABI_REAL_AI_EVAL_AUTHORIZED: 'true',
      ABI_REAL_AI_OPENAI_BASE_URL: 'https://api.example.com/v1',
      ABI_REAL_AI_OPENAI_MODEL: 'gpt-eval',
      ABI_REAL_AI_OPENAI_API_KEY: 'sk-dedicated-key',
    });

    expect(decision.allowed).toBe(false);
    expect(decision.status).toBe('refused');
    expect(decision.refusalReasons.some((r) => r.includes('ABI_REAL_AI_MAX_CALLS'))).toBe(true);
    expect(decision.refusalReasons.some((r) => r.includes('ABI_REAL_AI_MAX_OUTPUT_TOKENS'))).toBe(true);
    expect(decision.refusalReasons.some((r) => r.includes('ABI_REAL_AI_MAX_COST'))).toBe(true);
  });

  it('returns unverified when explicitly authorized with bounds but no target endpoint is configured', () => {
    const decision = evaluateRealEvalAuthorization({
      ABI_REAL_AI_EVAL_ENABLED: 'true',
      ABI_REAL_AI_EVAL_AUTHORIZED: 'true',
      ABI_REAL_AI_MAX_CALLS: '6',
      ABI_REAL_AI_MAX_OUTPUT_TOKENS: '128',
      ABI_REAL_AI_MAX_COST: '0.50',
    });

    expect(decision.allowed).toBe(false);
    expect(decision.status).toBe('unverified');
    expect(decision.missingProtocols).toEqual([...ALL_EVAL_PROTOCOLS]);
    expect(decision.refusalReasons.some((r) => r.includes(UNVERIFIED_MISSING_ENDPOINT_LABEL))).toBe(true);
  });

  it('allows a single explicitly authorized protocol while marking the other missing', () => {
    const decision = evaluateRealEvalAuthorization({
      ABI_REAL_AI_EVAL_ENABLED: 'true',
      ABI_REAL_AI_EVAL_AUTHORIZED: 'true',
      ABI_REAL_AI_MAX_CALLS: '3',
      ABI_REAL_AI_MAX_OUTPUT_TOKENS: '128',
      ABI_REAL_AI_MAX_COST: '0.25',
      ABI_REAL_AI_OPENAI_BASE_URL: 'https://api.example.com/v1',
      ABI_REAL_AI_OPENAI_MODEL: 'gpt-eval',
      ABI_REAL_AI_OPENAI_API_KEY: 'sk-dedicated-openai',
      ABI_REAL_AI_OPENAI_CURRENCY: 'USD',
      ABI_REAL_AI_OPENAI_INPUT_PRICE_PER_MILLION: '1.00',
      ABI_REAL_AI_OPENAI_OUTPUT_PRICE_PER_MILLION: '2.00',
    });

    expect(decision.allowed).toBe(true);
    expect(decision.status).toBe('allowed');
    expect(decision.targets.openai_chat_completions?.upstreamModelId).toBe('gpt-eval');
    expect(decision.targets.anthropic_messages).toBeUndefined();
    expect(decision.missingProtocols).toEqual(['anthropic_messages']);
    expect(decision.bounds).toEqual({
      maxCalls: 3,
      maxOutputTokens: 128,
      maxCost: '0.25',
      timeoutMs: 30_000,
    });
  });

  it('clamps bounds above hard caps and stops dispatching when maxCalls or maxCost is exceeded', () => {
    const decision = evaluateRealEvalAuthorization({
      ABI_REAL_AI_EVAL_ENABLED: 'true',
      ABI_REAL_AI_EVAL_AUTHORIZED: 'true',
      ABI_REAL_AI_MAX_CALLS: '999',
      ABI_REAL_AI_MAX_OUTPUT_TOKENS: '9999',
      ABI_REAL_AI_MAX_COST: '0.05',
      ABI_REAL_AI_OPENAI_BASE_URL: 'https://api.example.com/v1',
      ABI_REAL_AI_OPENAI_MODEL: 'gpt-eval',
      ABI_REAL_AI_OPENAI_API_KEY: 'sk-dedicated-openai',
    });

    expect(decision.allowed).toBe(false);
    expect(decision.status).toBe('refused');

    const tracker = new RealEvalBudgetTracker({
      maxCalls: 2,
      maxOutputTokens: 128,
      maxCost: '0.05000000',
      timeoutMs: 30_000,
    });
    expect(tracker.canDispatch()).toEqual({ allowed: true, reason: null });
    tracker.recordCall('0.03000000');
    expect(tracker.canDispatch()).toEqual({ allowed: true, reason: null });
    tracker.recordCall('0.02500000');
    expect(tracker.canDispatch()).toEqual({ allowed: false, reason: 'MAX_CALLS_EXCEEDED' });

    const costTracker = new RealEvalBudgetTracker({
      maxCalls: 5,
      maxOutputTokens: 128,
      maxCost: '0.05000000',
      timeoutMs: 30_000,
    });
    costTracker.recordCall('0.05000000');
    expect(costTracker.canDispatch()).toEqual({ allowed: false, reason: 'MAX_COST_EXCEEDED' });
  });
});

describe('ai-eval-runner', () => {
  const serversToClose: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (serversToClose.length > 0) {
      await serversToClose.pop()!.close();
    }
  });

  it('runMockAiEval runs fake + dual-protocol mock_http via real Pi AI and leaves real_provider unverified', async () => {
    const report = await runMockAiEval();

    expect(report.mode).toBe('mock');
    expect(report.fakeTier?.evidenceTier).toBe('fake');
    expect(report.fakeTier?.status).toBe('passed');
    expect(report.fakeTier?.scenarios.length).toBeGreaterThanOrEqual(5);

    expect(report.mockHttpTier?.evidenceTier).toBe('mock_http');
    expect(report.mockHttpTier?.status).toBe('passed');
    expect(report.mockHttpTier?.protocols).toHaveLength(2);

    expect(report.explorationEvalTier?.evidenceTier).toBe('mock_http');
    expect(report.explorationEvalTier?.status).toBe('passed');
    expect(report.explorationEvalTier?.scenarios).toHaveLength(16);
    expect(report.explorationEvalTier?.scenarios.every((s) => s.passed)).toBe(true);

    for (const proto of report.mockHttpTier!.protocols) {
      expect(proto.evidenceTier).toBe('mock_http');
      expect(proto.status).toBe('passed');
      expect(proto.requestsDispatched).toBe(3);
      expect(proto.serverRequestsObserved).toBe(3);
      expect(proto.capabilities?.text.status).toBe('passed');
      expect(proto.capabilities?.streaming.status).toBe('passed');
      expect(proto.capabilities?.streaming.deltaCount).toBeGreaterThanOrEqual(2);
      expect(proto.capabilities?.toolCalling.status).toBe('passed');
      expect(proto.capabilities?.usage.status).toBe('passed');
      expect(proto.capabilities?.cancel.localStopped).toBe(true);
      expect(proto.capabilities?.cancel.upstreamStopped).toBe(true);
      expect(proto.knownCost).not.toBeNull();
    }

    expect(report.realProviderTier.evidenceTier).toBe('real_provider');
    expect(report.realProviderTier.status).toBe('unverified');
    expect(report.realProviderTier.outboundRequestsAttempted).toBe(0);
    for (const proto of report.realProviderTier.protocols) {
      expect(proto.status).toBe('unverified');
      expect(proto.reason).toContain(UNVERIFIED_MISSING_ENDPOINT_LABEL);
    }

    const md = formatEvalReportMarkdown(report);
    expect(md).toContain('fake');
    expect(md).toContain('mock_http');
    expect(md).toContain('real_provider');
    expect(md).toContain(UNVERIFIED_MISSING_ENDPOINT_LABEL);
    expect(md).not.toContain('sk-eval-mock-secret');
  });

  it('runRealAiEval makes zero outbound requests when authorization is missing and never falls back to fake', async () => {
    const mock = await startMockOpenAiServer();
    serversToClose.push(mock);

    const report = await runRealAiEval({
      OPENAI_API_KEY: 'sk-ambient-should-be-ignored',
      ABI_REAL_AI_OPENAI_BASE_URL: `${mock.baseUrl}/v1`,
      ABI_REAL_AI_OPENAI_MODEL: 'gpt-eval',
      ABI_REAL_AI_OPENAI_API_KEY: 'sk-real-secret-never-leak',
      ABI_REAL_AI_OPENAI_ALLOW_PRIVATE_HTTP: 'true',
    });

    expect(mock.getRequestCount()).toBe(0);
    expect(report.mode).toBe('real');
    expect(report.fakeTier).toBeNull();
    expect(report.mockHttpTier).toBeNull();
    expect(report.realProviderTier.status).toBe('refused');
    expect(report.realProviderTier.outboundRequestsAttempted).toBe(0);
    expect(JSON.stringify(report)).not.toContain('sk-real-secret-never-leak');
    expect(JSON.stringify(report)).not.toContain('sk-ambient-should-be-ignored');
  });

  it('runRealAiEval enforces maxCalls cap and stops dispatching before exceeding limit', async () => {
    const mock = await startMockOpenAiServer();
    serversToClose.push(mock);

    const secret = 'sk-real-bounded-secret-999';
    const report = await runRealAiEval({
      ABI_REAL_AI_EVAL_ENABLED: 'true',
      ABI_REAL_AI_EVAL_AUTHORIZED: 'true',
      ABI_REAL_AI_MAX_CALLS: '1',
      ABI_REAL_AI_MAX_OUTPUT_TOKENS: '64',
      ABI_REAL_AI_MAX_COST: '0.50',
      ABI_REAL_AI_OPENAI_BASE_URL: `${mock.baseUrl}/v1`,
      ABI_REAL_AI_OPENAI_MODEL: 'gpt-bounded',
      ABI_REAL_AI_OPENAI_API_KEY: secret,
      ABI_REAL_AI_OPENAI_ALLOW_PRIVATE_HTTP: 'true',
      ABI_REAL_AI_OPENAI_CURRENCY: 'USD',
      ABI_REAL_AI_OPENAI_INPUT_PRICE_PER_MILLION: '1.00',
      ABI_REAL_AI_OPENAI_OUTPUT_PRICE_PER_MILLION: '2.00',
    });

    expect(mock.getRequestCount()).toBe(1);
    expect(report.realProviderTier.outboundRequestsAttempted).toBe(1);

    const openai = report.realProviderTier.protocols.find(
      (p) => p.protocol === 'openai_chat_completions',
    );
    const anthropic = report.realProviderTier.protocols.find(
      (p) => p.protocol === 'anthropic_messages',
    );
    expect(openai?.requestsDispatched).toBe(1);
    expect(openai?.capabilities?.text.status).toBe('passed');
    expect(openai?.capabilities?.toolCalling.status).toBe('skipped');
    expect(openai?.capabilities?.cancel.status).toBe('skipped');
    expect(openai?.uncoveredItems.some((item) => item.includes('MAX_CALLS_EXCEEDED'))).toBe(true);

    expect(anthropic?.status).toBe('unverified');
    expect(anthropic?.reason).toContain(UNVERIFIED_MISSING_ENDPOINT_LABEL);
    expect(JSON.stringify(report)).not.toContain(secret);
  });
});
