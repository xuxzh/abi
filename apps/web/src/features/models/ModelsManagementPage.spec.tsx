import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth-store';
import { ModelsManagementPage } from './ModelsManagementPage';

const PROVIDER_ID = '11111111-1111-4111-8111-111111111111';
const MODEL_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';
const GRANT_ID = '44444444-4444-4444-8444-444444444444';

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
    useAuthStore.setState({
      capabilities: {
        defaultRoute: '/workspace',
        nav: {
          chat: true,
          pages: true,
          dataSources: true,
          sqlWorkbench: true,
          recentChats: true,
          settings: true,
        },
        settings: {
          profile: true,
          users: true,
          roles: true,
          resourceGrants: true,
          models: true,
          systemSettings: true,
          audit: true,
        },
      },
      capabilitiesLoaded: true,
    });
  });

  it('renders providers with masked credential status, models, default toggle, and role grants', async () => {
    let defaultModelId: string | null = null;
    let defaultVersion = 1;
    const grants: Array<{
      id: string;
      subjectType: 'role';
      subjectId: string;
      subjectLabel: string;
      subjectCode: string;
      resourceKind: 'model';
      resourceId: string;
      action: 'use';
      status: 'active';
      createdBy: null;
      createdAt: string;
      revokedAt: null;
      revokedBy: null;
      revokeReason: null;
    }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/v1/models/default')) {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { modelId: string | null };
          defaultModelId = body.modelId;
          defaultVersion += 1;
        }
        return jsonEnvelope({
          modelId: defaultModelId,
          version: defaultVersion,
          updatedBy: null,
          updatedAt: '2026-12-31T00:00:00.000Z',
        });
      }
      if (url.includes(`/api/v1/models/${MODEL_ID}/grants/${GRANT_ID}/revoke`)) {
        grants.length = 0;
        return jsonEnvelope({
          id: GRANT_ID,
          subjectType: 'role',
          subjectId: ROLE_ID,
          subjectLabel: 'Analysts',
          subjectCode: 'analysts',
          resourceKind: 'model',
          resourceId: MODEL_ID,
          action: 'use',
          status: 'revoked',
          createdBy: null,
          createdAt: '2026-12-31T00:00:00.000Z',
          revokedAt: '2026-12-31T00:01:00.000Z',
          revokedBy: null,
          revokeReason: '',
        });
      }
      if (url.includes(`/api/v1/models/${MODEL_ID}/grants`)) {
        if (init?.method === 'POST') {
          const item = {
            id: GRANT_ID,
            subjectType: 'role' as const,
            subjectId: ROLE_ID,
            subjectLabel: 'Analysts',
            subjectCode: 'analysts',
            resourceKind: 'model' as const,
            resourceId: MODEL_ID,
            action: 'use' as const,
            status: 'active' as const,
            createdBy: null,
            createdAt: '2026-12-31T00:00:00.000Z',
            revokedAt: null,
            revokedBy: null,
            revokeReason: null,
          };
          grants.push(item);
          return jsonEnvelope(item);
        }
        return jsonEnvelope({ items: grants, total: grants.length, page: 1, pageSize: 200 });
      }
      if (url.includes('/api/v1/resource-grants/subjects')) {
        return jsonEnvelope({
          roles: [{ id: ROLE_ID, code: 'analysts', name: 'Analysts', isBuiltin: false }],
          users: [],
        });
      }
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

    const user = userEvent.setup();
    await waitFor(() => {
      expect(screen.getAllByText('Primary OpenAI').length).toBeGreaterThan(0);
    });
    expect(screen.getByText('Credential configured')).toBeInTheDocument();
    expect(screen.getByText(/X-Tenant/)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('GPT-4o')).toBeInTheDocument();
    });
    expect(screen.getByText('Probe Required')).toBeInTheDocument();

    // Grant role and revoke
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Grant use' })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: 'Grant use' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
    });

    // Set as default model
    await user.click(screen.getByRole('button', { name: 'Set default' }));
    await waitFor(() => {
      expect(screen.getByText('Default')).toBeInTheDocument();
    });
  });

  it('hides role grant mutation controls when user lacks role.manage', async () => {
    useAuthStore.setState({
      capabilities: {
        defaultRoute: '/workspace',
        nav: {
          chat: true,
          pages: true,
          dataSources: true,
          sqlWorkbench: true,
          recentChats: true,
          settings: true,
        },
        settings: {
          profile: true,
          users: false,
          roles: false,
          resourceGrants: false,
          models: true,
          systemSettings: false,
          audit: false,
        },
      },
      capabilitiesLoaded: true,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/v1/models/default')) {
        return jsonEnvelope({
          modelId: null,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T00:00:00.000Z',
        });
      }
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
              inputPricePerMillion: null,
              outputPricePerMillion: null,
              cacheReadPricePerMillion: null,
              cacheWritePricePerMillion: null,
              capabilityEvidence: {
                textReady: true,
                streamingReady: true,
                toolCallingStatus: 'unknown',
                usageStatus: 'unknown',
                cancelStatus: 'unknown',
                probedAt: '2026-12-31T00:00:00.000Z',
                probedConfigVersion: 1,
              },
              chatReady: true,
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
              hasExtraHeaders: false,
              extraHeaderNames: [],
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
      expect(screen.getByText('GPT-4o')).toBeInTheDocument();
    });
    expect(
      screen.getByText('Managing model role grants requires both model.manage and role.manage.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Grant use' })).not.toBeInTheDocument();
  });
});
