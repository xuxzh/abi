import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelsManagementPage } from './ModelsManagementPage';

const PROVIDER_ID = '11111111-1111-4111-8111-111111111111';
const MODEL_ID = '22222222-2222-4222-8222-222222222222';

function jsonEnvelope(data: unknown) {
  return new Response(
    JSON.stringify({
      success: true,
      code: 0,
      data,
      timestamp: '2026-12-31T00:00:00.000Z',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('ModelsManagementPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders providers with masked credential status and models with probe-required badge', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/v1/model-providers/${PROVIDER_ID}/models`)) {
        return jsonEnvelope({
          items: [
            {
              id: MODEL_ID,
              providerId: PROVIDER_ID,
              providerName: 'Primary OpenAI',
              providerProtocol: 'openai_chat_completions',
              providerStatus: 'active',
              upstreamModelId: 'gpt-4o',
              displayName: 'GPT-4o',
              contextWindowTokens: 128000,
              maxOutputTokens: 4096,
              currency: 'USD',
              inputPricePerMillion: '2.500000',
              outputPricePerMillion: '10.000000',
              cacheReadPricePerMillion: null,
              cacheWritePricePerMillion: null,
              capabilityEvidence: {
                textReady: false,
                streamingReady: false,
                toolCallingStatus: 'unknown',
                usageStatus: 'unknown',
                cancelStatus: 'unknown',
                probedAt: null,
                probedConfigVersion: null,
              },
              chatReady: false,
              status: 'active',
              configVersion: 1,
              createdAt: '2026-12-31T00:00:00.000Z',
              updatedAt: '2026-12-31T00:00:00.000Z',
            },
          ],
        });
      }
      if (url.includes('/api/v1/model-providers')) {
        return jsonEnvelope({
          items: [
            {
              id: PROVIDER_ID,
              name: 'Primary OpenAI',
              protocol: 'openai_chat_completions',
              baseUrl: 'https://api.example.com/v1',
              authMode: 'api_key',
              allowPrivateHttp: false,
              hasApiKey: true,
              hasExtraHeaders: true,
              extraHeaderNames: ['X-Tenant'],
              status: 'active',
              configVersion: 1,
              modelCount: 1,
              createdAt: '2026-12-31T00:00:00.000Z',
              updatedAt: '2026-12-31T00:00:00.000Z',
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <ModelsManagementPage />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText('Primary OpenAI').length).toBeGreaterThan(0);
    });
    expect(screen.getByText('Credential configured')).toBeInTheDocument();
    expect(screen.getByText(/X-Tenant/)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('GPT-4o')).toBeInTheDocument();
    });
    expect(screen.getByText('Probe Required')).toBeInTheDocument();
  });
});
