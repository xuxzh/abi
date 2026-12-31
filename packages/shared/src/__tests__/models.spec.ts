import { describe, expect, it } from 'vitest';
import {
  CreateModelProviderRequestSchema,
  CreateModelRequestSchema,
  DecimalUnitPriceSchema,
  ModelProviderBaseUrlSchema,
  ModelProviderExtraHeadersSchema,
  ModelProviderProtocolSchema,
  UpdateModelProviderRequestSchema,
  hasProviderTargetChanged,
  isModelChatReady,
  normalizeProviderBaseUrl,
  resolveSelectedModel,
} from '../models.js';

describe('@abi/shared model provider & model contracts', () => {
  it('supports only OpenAI Chat Completions and Anthropic Messages protocols', () => {
    expect(ModelProviderProtocolSchema.safeParse('openai_chat_completions').success).toBe(true);
    expect(ModelProviderProtocolSchema.safeParse('anthropic_messages').success).toBe(true);
    expect(ModelProviderProtocolSchema.safeParse('openai_responses').success).toBe(false);
    expect(ModelProviderProtocolSchema.safeParse('gemini_native').success).toBe(false);
  });

  it('normalizes valid base URLs and rejects userinfo, query, fragment, and non-HTTP schemes', () => {
    expect(ModelProviderBaseUrlSchema.safeParse('https://api.openai.com/v1/').success).toBe(true);
    expect(ModelProviderBaseUrlSchema.safeParse('http://10.0.0.12:8000/v1').success).toBe(true);
    expect(normalizeProviderBaseUrl('https://API.OPENAI.COM:443/v1/')).toBe(
      'https://api.openai.com/v1',
    );
    expect(normalizeProviderBaseUrl('https://llm.internal:8443/anthropic///')).toBe(
      'https://llm.internal:8443/anthropic',
    );

    expect(
      ModelProviderBaseUrlSchema.safeParse('https://user:pass@api.openai.com/v1').success,
    ).toBe(false);
    expect(ModelProviderBaseUrlSchema.safeParse('https://api.openai.com/v1?key=abc').success).toBe(
      false,
    );
    expect(ModelProviderBaseUrlSchema.safeParse('https://api.openai.com/v1#frag').success).toBe(
      false,
    );
    expect(ModelProviderBaseUrlSchema.safeParse('ftp://api.openai.com/v1').success).toBe(false);
    expect(ModelProviderBaseUrlSchema.safeParse('https://api.openai.com/v1\r\n').success).toBe(
      false,
    );
  });

  it('validates extra headers limits and forbids controlled headers', () => {
    expect(
      ModelProviderExtraHeadersSchema.safeParse({
        'X-Custom-Tenant': 'acme',
        'X-Trace-Source': 'abi',
      }).success,
    ).toBe(true);

    const forbidden = [
      'Host',
      'authorization',
      'Proxy-Authorization',
      'Cookie',
      'Set-Cookie',
      'Content-Length',
      'Transfer-Encoding',
      'Connection',
      'X-Api-Key',
    ];
    for (const name of forbidden) {
      expect(ModelProviderExtraHeadersSchema.safeParse({ [name]: 'evil' }).success).toBe(false);
    }

    // Duplicate header names differing only by case
    expect(
      ModelProviderExtraHeadersSchema.safeParse({
        'X-Custom': 'a',
        'x-custom': 'b',
      }).success,
    ).toBe(false);

    // Control characters / CRLF injection
    expect(
      ModelProviderExtraHeadersSchema.safeParse({
        'X-Custom': 'ok\r\nX-Injected: 1',
      }).success,
    ).toBe(false);

    // Too many headers (>16)
    const tooMany: Record<string, string> = {};
    for (let i = 0; i < 17; i += 1) {
      tooMany[`X-Custom-${i}`] = 'v';
    }
    expect(ModelProviderExtraHeadersSchema.safeParse(tooMany).success).toBe(false);

    // Name too long (>64)
    expect(
      ModelProviderExtraHeadersSchema.safeParse({
        [`X-${'A'.repeat(63)}`]: 'v',
      }).success,
    ).toBe(false);

    // Value too long (>4096)
    expect(
      ModelProviderExtraHeadersSchema.safeParse({
        'X-Long': 'v'.repeat(4097),
      }).success,
    ).toBe(false);
  });

  it('validates exact non-negative decimal unit prices', () => {
    expect(DecimalUnitPriceSchema.safeParse('0').success).toBe(true);
    expect(DecimalUnitPriceSchema.safeParse('0.00').success).toBe(true);
    expect(DecimalUnitPriceSchema.safeParse('15.5').success).toBe(true);
    expect(DecimalUnitPriceSchema.safeParse('123.456789').success).toBe(true);

    expect(DecimalUnitPriceSchema.safeParse('-1').success).toBe(false);
    expect(DecimalUnitPriceSchema.safeParse('1.1234567').success).toBe(false);
    expect(DecimalUnitPriceSchema.safeParse('1e-5').success).toBe(false);
    expect(DecimalUnitPriceSchema.safeParse('abc').success).toBe(false);
    expect(DecimalUnitPriceSchema.safeParse('').success).toBe(false);
  });

  it('requires apiKey when creating a provider with api_key auth mode and allows omitting for none', () => {
    expect(
      CreateModelProviderRequestSchema.safeParse({
        name: 'OpenAI Prod',
        protocol: 'openai_chat_completions',
        baseUrl: 'https://api.openai.com/v1',
        authMode: 'api_key',
      }).success,
    ).toBe(false);

    expect(
      CreateModelProviderRequestSchema.safeParse({
        name: 'OpenAI Prod',
        protocol: 'openai_chat_completions',
        baseUrl: 'https://api.openai.com/v1',
        authMode: 'api_key',
        apiKey: 'sk-test-123',
      }).success,
    ).toBe(true);

    expect(
      CreateModelProviderRequestSchema.safeParse({
        name: 'Internal vLLM',
        protocol: 'openai_chat_completions',
        baseUrl: 'http://10.0.0.5:8000/v1',
        authMode: 'none',
        allowPrivateHttp: true,
      }).success,
    ).toBe(true);

    expect(
      UpdateModelProviderRequestSchema.safeParse({
        name: 'Renamed',
      }).success,
    ).toBe(true);
  });

  it('validates create model request with currency and four exact prices', () => {
    expect(
      CreateModelRequestSchema.safeParse({
        upstreamModelId: 'gpt-4o',
        displayName: 'GPT-4o',
        contextWindowTokens: 128000,
        maxOutputTokens: 4096,
        currency: 'USD',
        inputPricePerMillion: '2.50',
        outputPricePerMillion: '10.00',
        cacheReadPricePerMillion: '1.25',
        cacheWritePricePerMillion: null,
      }).success,
    ).toBe(true);

    expect(
      CreateModelRequestSchema.safeParse({
        upstreamModelId: 'gpt-4o',
        displayName: 'GPT-4o',
        contextWindowTokens: 4096,
        maxOutputTokens: 8192,
        currency: 'EUR',
      }).success,
    ).toBe(false);
  });

  it('detects target changes on protocol, host, port, or basePath but ignores trailing slash', () => {
    const base = {
      protocol: 'openai_chat_completions' as const,
      baseUrl: 'https://api.example.com/v1',
    };
    expect(
      hasProviderTargetChanged(base, {
        protocol: 'openai_chat_completions',
        baseUrl: 'https://api.example.com/v1/',
      }),
    ).toBe(false);
    expect(
      hasProviderTargetChanged(base, {
        protocol: 'anthropic_messages',
        baseUrl: 'https://api.example.com/v1',
      }),
    ).toBe(true);
    expect(
      hasProviderTargetChanged(base, {
        protocol: 'openai_chat_completions',
        baseUrl: 'http://api.example.com/v1',
      }),
    ).toBe(true);
    expect(
      hasProviderTargetChanged(base, {
        protocol: 'openai_chat_completions',
        baseUrl: 'https://other.example.com/v1',
      }),
    ).toBe(true);
    expect(
      hasProviderTargetChanged(base, {
        protocol: 'openai_chat_completions',
        baseUrl: 'https://api.example.com:8443/v1',
      }),
    ).toBe(true);
    expect(
      hasProviderTargetChanged(base, {
        protocol: 'openai_chat_completions',
        baseUrl: 'https://api.example.com/v2',
      }),
    ).toBe(true);
  });

  it('computes chat readiness only when provider & model are active and text + streaming passed', () => {
    expect(
      isModelChatReady({
        providerStatus: 'active',
        modelStatus: 'active',
        textReady: true,
        streamingReady: true,
      }),
    ).toBe(true);
    expect(
      isModelChatReady({
        providerStatus: 'active',
        modelStatus: 'active',
        textReady: true,
        streamingReady: false,
      }),
    ).toBe(false);
    expect(
      isModelChatReady({
        providerStatus: 'disabled',
        modelStatus: 'active',
        textReady: true,
        streamingReady: true,
      }),
    ).toBe(false);
    expect(
      isModelChatReady({
        providerStatus: 'active',
        modelStatus: 'archived',
        textReady: true,
        streamingReady: true,
      }),
    ).toBe(false);
  });

  it('resolves selected model strictly by Q15 priority and forces reconfirmation on invalid previous model', () => {
    const m1 = '11111111-1111-4111-8111-111111111111';
    const m2 = '22222222-2222-4222-8222-222222222222';
    const revoked = '99999999-9999-4999-8999-999999999999';

    // 1. Explicit selection wins
    expect(
      resolveSelectedModel({
        availableModelIds: [m1, m2],
        explicitModelId: m2,
        conversationLastModelId: m1,
        defaultModelId: m1,
      }),
    ).toEqual({ status: 'selected', modelId: m2, source: 'explicit' });

    // Invalid explicit selection forces reconfirmation (does not fall back)
    expect(
      resolveSelectedModel({
        availableModelIds: [m1, m2],
        explicitModelId: revoked,
        conversationLastModelId: m1,
        defaultModelId: m1,
      }),
    ).toEqual({ status: 'reconfirmation_required', invalidModelId: revoked, source: 'explicit' });

    // 2. Conversation last model wins over default
    expect(
      resolveSelectedModel({
        availableModelIds: [m1, m2],
        conversationLastModelId: m2,
        defaultModelId: m1,
      }),
    ).toEqual({ status: 'selected', modelId: m2, source: 'conversation' });

    // Invalid conversation last model forces reconfirmation even with default or single candidate
    expect(
      resolveSelectedModel({
        availableModelIds: [m1],
        conversationLastModelId: revoked,
        defaultModelId: m1,
      }),
    ).toEqual({
      status: 'reconfirmation_required',
      invalidModelId: revoked,
      source: 'conversation',
    });

    // 3. Instance default model
    expect(
      resolveSelectedModel({
        availableModelIds: [m1, m2],
        defaultModelId: m2,
      }),
    ).toEqual({ status: 'selected', modelId: m2, source: 'default' });

    // Unauthorized/unavailable default falls through to candidate rules
    expect(
      resolveSelectedModel({
        availableModelIds: [m1],
        defaultModelId: revoked,
      }),
    ).toEqual({ status: 'selected', modelId: m1, source: 'single_candidate' });

    // 4. Multiple candidates without default require selection
    expect(
      resolveSelectedModel({
        availableModelIds: [m1, m2],
        defaultModelId: revoked,
      }),
    ).toEqual({ status: 'selection_required', candidateCount: 2 });

    // 5. No candidates reports unavailable
    expect(
      resolveSelectedModel({
        availableModelIds: [],
      }),
    ).toEqual({ status: 'unavailable', candidateCount: 0 });
  });
});
