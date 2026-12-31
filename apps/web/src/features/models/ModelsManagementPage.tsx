import type {
  ModelCurrency,
  ModelProviderAuthMode,
  ModelProviderProtocol,
  ModelProviderSummary,
  ModelSummary,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from '@/components/ui';
import { useAuthStore } from '@/stores/auth-store';
import { ModelRoleGrantsPanel } from './ModelRoleGrantsPanel';
import {
  DEFAULT_MODEL_QUERY_KEY,
  MODELS_QUERY_KEY,
  MODEL_PROVIDERS_QUERY_KEY,
  archiveModel,
  archiveModelProvider,
  createModel,
  createModelProvider,
  disableModel,
  disableModelProvider,
  enableModel,
  enableModelProvider,
  fetchDefaultModel,
  fetchModelProviders,
  fetchProviderModels,
  testModelProviderConnection,
  updateDefaultModel,
} from './models-api';

interface ProviderFormState {
  name: string;
  protocol: ModelProviderProtocol;
  baseUrl: string;
  authMode: ModelProviderAuthMode;
  apiKey: string;
  allowPrivateHttp: boolean;
  extraHeadersText: string;
}

const EMPTY_PROVIDER_FORM: ProviderFormState = {
  name: '',
  protocol: 'openai_chat_completions',
  baseUrl: '',
  authMode: 'api_key',
  apiKey: '',
  allowPrivateHttp: false,
  extraHeadersText: '',
};

interface ModelFormState {
  upstreamModelId: string;
  displayName: string;
  contextWindowTokens: string;
  maxOutputTokens: string;
  currency: ModelCurrency;
  inputPricePerMillion: string;
  outputPricePerMillion: string;
  cacheReadPricePerMillion: string;
  cacheWritePricePerMillion: string;
}

const EMPTY_MODEL_FORM: ModelFormState = {
  upstreamModelId: '',
  displayName: '',
  contextWindowTokens: '128000',
  maxOutputTokens: '4096',
  currency: 'USD',
  inputPricePerMillion: '',
  outputPricePerMillion: '',
  cacheReadPricePerMillion: '',
  cacheWritePricePerMillion: '',
};

function parseExtraHeadersText(raw: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const headers: Record<string, string> = {};
  for (const line of trimmed.split('\n')) {
    const entry = line.trim();
    if (!entry) continue;
    const idx = entry.indexOf(':');
    if (idx <= 0) {
      throw new Error('Header format must be "Name: Value"');
    }
    headers[entry.slice(0, idx).trim()] = entry.slice(idx + 1).trim();
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function statusBadgeVariant(status: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'active') return 'default';
  if (status === 'disabled') return 'secondary';
  return 'outline';
}

export function ModelsManagementPage() {
  const { t } = useTranslation(['models', 'common']);
  const queryClient = useQueryClient();
  const canManageGrants = useAuthStore((state) => Boolean(state.capabilities?.settings.roles));

  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [showCreateProvider, setShowCreateProvider] = useState(false);
  const [providerForm, setProviderForm] = useState<ProviderFormState>(EMPTY_PROVIDER_FORM);
  const [modelForm, setModelForm] = useState<ModelFormState>(EMPTY_MODEL_FORM);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );

  const providersQuery = useQuery({
    queryKey: MODEL_PROVIDERS_QUERY_KEY,
    queryFn: ({ signal }) => fetchModelProviders(false, signal),
  });

  const providers = providersQuery.data?.items ?? [];
  const selectedProvider: ModelProviderSummary | null =
    providers.find((item) => item.id === selectedProviderId) ?? providers[0] ?? null;

  const modelsQuery = useQuery({
    queryKey: [...MODELS_QUERY_KEY, selectedProvider?.id ?? 'none'],
    queryFn: ({ signal }) => fetchProviderModels(selectedProvider!.id, false, signal),
    enabled: Boolean(selectedProvider),
  });

  const defaultModelQuery = useQuery({
    queryKey: DEFAULT_MODEL_QUERY_KEY,
    queryFn: ({ signal }) => fetchDefaultModel(signal),
  });

  const invalidateAll = async () => {
    await queryClient.invalidateQueries({ queryKey: MODEL_PROVIDERS_QUERY_KEY });
    await queryClient.invalidateQueries({ queryKey: MODELS_QUERY_KEY });
    await queryClient.invalidateQueries({ queryKey: DEFAULT_MODEL_QUERY_KEY });
  };

  const setDefaultModelMutation = useMutation({
    mutationFn: (modelId: string | null) =>
      updateDefaultModel(modelId, defaultModelQuery.data?.version ?? 1),
    onSuccess: async () => {
      setFeedback({ kind: 'success', message: t('models:defaultModelUpdated') });
      await invalidateAll();
    },
    onError: (err) => {
      setFeedback({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    },
  });

  const createProviderMutation = useMutation({
    mutationFn: async () => {
      const extraHeaders = parseExtraHeadersText(providerForm.extraHeadersText);
      return createModelProvider({
        name: providerForm.name.trim(),
        protocol: providerForm.protocol,
        baseUrl: providerForm.baseUrl.trim(),
        authMode: providerForm.authMode,
        ...(providerForm.authMode === 'api_key' ? { apiKey: providerForm.apiKey.trim() } : {}),
        ...(extraHeaders ? { extraHeaders } : {}),
        allowPrivateHttp: providerForm.allowPrivateHttp,
      });
    },
    onSuccess: async (created) => {
      setProviderForm(EMPTY_PROVIDER_FORM);
      setShowCreateProvider(false);
      setSelectedProviderId(created.id);
      setFeedback({ kind: 'success', message: t('models:providerCreated') });
      await invalidateAll();
    },
    onError: (err) => {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const testProviderMutation = useMutation({
    mutationFn: (id: string) => testModelProviderConnection(id, {}),
    onSuccess: (res) => {
      setFeedback({
        kind: res.ok ? 'success' : 'error',
        message: res.ok
          ? t('models:testSuccess', { durationMs: res.durationMs })
          : t('models:testFailed', {
              durationMs: res.durationMs,
              code: res.errorCode ?? 'UNKNOWN',
            }),
      });
    },
    onError: (err) => {
      setFeedback({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    },
  });

  const toggleProviderMutation = useMutation({
    mutationFn: ({ id, enable }: { id: string; enable: boolean }) =>
      enable ? enableModelProvider(id) : disableModelProvider(id),
    onSuccess: async () => {
      await invalidateAll();
    },
    onError: (err) => {
      setFeedback({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    },
  });

  const archiveProviderMutation = useMutation({
    mutationFn: (id: string) => archiveModelProvider(id),
    onSuccess: async (res) => {
      setSelectedProviderId(null);
      setFeedback({
        kind: 'success',
        message: t('models:providerArchived', {
          models: res.archivedModelCount,
          secrets: res.clearedSecretCount,
        }),
      });
      await invalidateAll();
    },
    onError: (err) => {
      setFeedback({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    },
  });

  const createModelMutation = useMutation({
    mutationFn: async () => {
      if (!selectedProvider) throw new Error('No provider selected');
      return createModel(selectedProvider.id, {
        upstreamModelId: modelForm.upstreamModelId.trim(),
        displayName: modelForm.displayName.trim(),
        contextWindowTokens: Number.parseInt(modelForm.contextWindowTokens, 10),
        maxOutputTokens: Number.parseInt(modelForm.maxOutputTokens, 10),
        currency: modelForm.currency,
        inputPricePerMillion: modelForm.inputPricePerMillion.trim() || null,
        outputPricePerMillion: modelForm.outputPricePerMillion.trim() || null,
        cacheReadPricePerMillion: modelForm.cacheReadPricePerMillion.trim() || null,
        cacheWritePricePerMillion: modelForm.cacheWritePricePerMillion.trim() || null,
      });
    },
    onSuccess: async () => {
      setModelForm(EMPTY_MODEL_FORM);
      setFeedback({ kind: 'success', message: t('models:modelCreated') });
      await invalidateAll();
    },
    onError: (err) => {
      setFeedback({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    },
  });

  const toggleModelMutation = useMutation({
    mutationFn: ({ id, enable }: { id: string; enable: boolean }) =>
      enable ? enableModel(id) : disableModel(id),
    onSuccess: async () => {
      await invalidateAll();
    },
    onError: (err) => {
      setFeedback({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    },
  });

  const archiveModelMutation = useMutation({
    mutationFn: (id: string) => archiveModel(id),
    onSuccess: async () => {
      setFeedback({ kind: 'success', message: t('models:modelArchived') });
      await invalidateAll();
    },
    onError: (err) => {
      setFeedback({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    },
  });

  const models: readonly ModelSummary[] = modelsQuery.data?.items ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-lg font-semibold">{t('models:title')}</h3>
          <p className="text-sm text-muted-foreground">{t('models:subtitle')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          onClick={() => setShowCreateProvider((prev) => !prev)}
        >
          {showCreateProvider ? t('common:cancel') : t('models:createProvider')}
        </Button>
      </div>

      {feedback && (
        <Alert variant={feedback.kind === 'error' ? 'destructive' : 'default'}>
          {feedback.message}
        </Alert>
      )}

      {showCreateProvider && (
        <Card>
          <CardHeader>
            <CardTitle>{t('models:createProviderTitle')}</CardTitle>
            <CardDescription>{t('models:securityHint')}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="provider-name">{t('models:fieldName')}</Label>
              <Input
                id="provider-name"
                value={providerForm.name}
                onChange={(e) => setProviderForm((p) => ({ ...p, name: e.target.value }))}
                placeholder={t('models:fieldNamePlaceholder')}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="provider-protocol">{t('models:fieldProtocol')}</Label>
              <select
                id="provider-protocol"
                className="flex h-9 w-full rounded-sm border border-input bg-background px-3 text-sm"
                value={providerForm.protocol}
                onChange={(e) =>
                  setProviderForm((p) => ({
                    ...p,
                    protocol: e.target.value as ModelProviderProtocol,
                  }))
                }
              >
                <option value="openai_chat_completions">OpenAI Chat Completions</option>
                <option value="anthropic_messages">Anthropic Messages</option>
              </select>
            </div>

            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="provider-base-url">{t('models:fieldBaseUrl')}</Label>
              <Input
                id="provider-base-url"
                value={providerForm.baseUrl}
                onChange={(e) => setProviderForm((p) => ({ ...p, baseUrl: e.target.value }))}
                placeholder="https://api.openai.com/v1"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="provider-auth-mode">{t('models:fieldAuthMode')}</Label>
              <select
                id="provider-auth-mode"
                className="flex h-9 w-full rounded-sm border border-input bg-background px-3 text-sm"
                value={providerForm.authMode}
                onChange={(e) =>
                  setProviderForm((p) => ({
                    ...p,
                    authMode: e.target.value as ModelProviderAuthMode,
                    apiKey: e.target.value === 'none' ? '' : p.apiKey,
                  }))
                }
              >
                <option value="api_key">{t('models:authModeApiKey')}</option>
                <option value="none">{t('models:authModeNone')}</option>
              </select>
            </div>

            {providerForm.authMode === 'api_key' && (
              <div className="space-y-1">
                <Label htmlFor="provider-api-key">{t('models:fieldApiKey')}</Label>
                <Input
                  id="provider-api-key"
                  type="password"
                  autoComplete="new-password"
                  value={providerForm.apiKey}
                  onChange={(e) => setProviderForm((p) => ({ ...p, apiKey: e.target.value }))}
                  placeholder={t('models:fieldApiKeyPlaceholder')}
                />
              </div>
            )}

            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="provider-extra-headers">{t('models:fieldExtraHeaders')}</Label>
              <textarea
                id="provider-extra-headers"
                rows={2}
                className="w-full rounded-sm border border-input bg-background px-3 py-2 text-sm"
                value={providerForm.extraHeadersText}
                onChange={(e) =>
                  setProviderForm((p) => ({ ...p, extraHeadersText: e.target.value }))
                }
                placeholder="X-Tenant-Id: acme"
              />
            </div>

            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input
                type="checkbox"
                checked={providerForm.allowPrivateHttp}
                onChange={(e) =>
                  setProviderForm((p) => ({ ...p, allowPrivateHttp: e.target.checked }))
                }
              />
              <span>{t('models:fieldAllowPrivateHttp')}</span>
            </label>

            <div className="flex justify-end gap-2 sm:col-span-2">
              <Button
                type="button"
                size="sm"
                disabled={createProviderMutation.isPending}
                onClick={() => createProviderMutation.mutate()}
              >
                {t('common:save')}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-1">
          <CardHeader>
            <CardTitle>{t('models:providersList')}</CardTitle>
            <CardDescription>{t('models:providersCount', { count: providers.length })}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {providersQuery.isLoading ? (
              <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
            ) : providers.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('models:emptyProviders')}</p>
            ) : (
              providers.map((provider) => {
                const isSelected = selectedProvider?.id === provider.id;
                return (
                  <button
                    key={provider.id}
                    type="button"
                    onClick={() => setSelectedProviderId(provider.id)}
                    className={`rounded-sm border p-3 text-left transition-colors ${
                      isSelected
                        ? 'border-primary bg-accent'
                        : 'border-split hover:bg-accent/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{provider.name}</span>
                      <Badge variant={statusBadgeVariant(provider.status)}>
                        {t(`models:status_${provider.status}`)}
                      </Badge>
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground">
                      {provider.protocol} · {provider.baseUrl}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {provider.authMode === 'none'
                        ? t('models:authModeNone')
                        : provider.hasApiKey
                          ? t('models:credentialSet')
                          : t('models:credentialUnset')}
                    </p>
                  </button>
                );
              })
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>
              {selectedProvider ? selectedProvider.name : t('models:selectProviderHint')}
            </CardTitle>
            {selectedProvider && (
              <CardDescription>
                {selectedProvider.baseUrl} · v{selectedProvider.configVersion}
                {selectedProvider.extraHeaderNames.length > 0 &&
                  ` · ${t('models:extraHeadersLabel')}: ${selectedProvider.extraHeaderNames.join(', ')}`}
              </CardDescription>
            )}
          </CardHeader>

          {selectedProvider && (
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={testProviderMutation.isPending}
                  onClick={() => testProviderMutation.mutate(selectedProvider.id)}
                >
                  {t('models:testConnection')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    toggleProviderMutation.mutate({
                      id: selectedProvider.id,
                      enable: selectedProvider.status === 'disabled',
                    })
                  }
                >
                  {selectedProvider.status === 'disabled'
                    ? t('models:enable')
                    : t('models:disable')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  onClick={() => archiveProviderMutation.mutate(selectedProvider.id)}
                >
                  {t('models:archive')}
                </Button>
              </div>

              <div className="space-y-2 border-t border-split pt-4">
                <h4 className="text-sm font-semibold">{t('models:modelsSection')}</h4>
                {models.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t('models:emptyModels')}</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {models.map((model: ModelSummary) => {
                      const isDefault = defaultModelQuery.data?.modelId === model.id;
                      return (
                        <div
                          key={model.id}
                          className="rounded-sm border border-split p-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="font-medium">{model.displayName}</span>
                                <Badge variant={statusBadgeVariant(model.status)}>
                                  {t(`models:status_${model.status}`)}
                                </Badge>
                                <Badge variant={model.chatReady ? 'default' : 'outline'}>
                                  {model.chatReady
                                    ? t('models:chatReady')
                                    : t('models:probeRequired')}
                                </Badge>
                                {isDefault && (
                                  <Badge variant="secondary">{t('models:defaultModelBadge')}</Badge>
                                )}
                              </div>
                              <p className="mt-1 text-xs text-muted-foreground">
                                {model.upstreamModelId} · {model.contextWindowTokens} /{' '}
                                {model.maxOutputTokens} · {model.currency}
                              </p>
                            </div>
                            <div className="flex gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                disabled={setDefaultModelMutation.isPending}
                                onClick={() =>
                                  setDefaultModelMutation.mutate(isDefault ? null : model.id)
                                }
                              >
                                {isDefault ? t('models:clearDefault') : t('models:setDefault')}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                onClick={() =>
                                  toggleModelMutation.mutate({
                                    id: model.id,
                                    enable: model.status === 'disabled',
                                  })
                                }
                              >
                                {model.status === 'disabled'
                                  ? t('models:enable')
                                  : t('models:disable')}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="destructive"
                                onClick={() => archiveModelMutation.mutate(model.id)}
                              >
                                {t('models:archive')}
                              </Button>
                            </div>
                          </div>
                          <ModelRoleGrantsPanel
                            modelId={model.id}
                            canManageGrants={canManageGrants}
                            onFeedback={setFeedback}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="grid gap-3 border-t border-split pt-4 sm:grid-cols-2">
                <h4 className="text-sm font-semibold sm:col-span-2">{t('models:addModelTitle')}</h4>
                <div className="space-y-1">
                  <Label htmlFor="model-upstream-id">{t('models:fieldUpstreamModelId')}</Label>
                  <Input
                    id="model-upstream-id"
                    value={modelForm.upstreamModelId}
                    onChange={(e) =>
                      setModelForm((m) => ({ ...m, upstreamModelId: e.target.value }))
                    }
                    placeholder="gpt-4o"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="model-display-name">{t('models:fieldDisplayName')}</Label>
                  <Input
                    id="model-display-name"
                    value={modelForm.displayName}
                    onChange={(e) => setModelForm((m) => ({ ...m, displayName: e.target.value }))}
                    placeholder="GPT-4o"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="model-context-window">{t('models:fieldContextWindow')}</Label>
                  <Input
                    id="model-context-window"
                    type="number"
                    value={modelForm.contextWindowTokens}
                    onChange={(e) =>
                      setModelForm((m) => ({ ...m, contextWindowTokens: e.target.value }))
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="model-max-output">{t('models:fieldMaxOutput')}</Label>
                  <Input
                    id="model-max-output"
                    type="number"
                    value={modelForm.maxOutputTokens}
                    onChange={(e) =>
                      setModelForm((m) => ({ ...m, maxOutputTokens: e.target.value }))
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="model-currency">{t('models:fieldCurrency')}</Label>
                  <select
                    id="model-currency"
                    className="flex h-9 w-full rounded-sm border border-input bg-background px-3 text-sm"
                    value={modelForm.currency}
                    onChange={(e) =>
                      setModelForm((m) => ({ ...m, currency: e.target.value as ModelCurrency }))
                    }
                  >
                    <option value="USD">USD</option>
                    <option value="CNY">CNY</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="model-input-price">{t('models:fieldInputPrice')}</Label>
                  <Input
                    id="model-input-price"
                    value={modelForm.inputPricePerMillion}
                    onChange={(e) =>
                      setModelForm((m) => ({ ...m, inputPricePerMillion: e.target.value }))
                    }
                    placeholder="2.50"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="model-output-price">{t('models:fieldOutputPrice')}</Label>
                  <Input
                    id="model-output-price"
                    value={modelForm.outputPricePerMillion}
                    onChange={(e) =>
                      setModelForm((m) => ({ ...m, outputPricePerMillion: e.target.value }))
                    }
                    placeholder="10.00"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="model-cache-read-price">{t('models:fieldCacheReadPrice')}</Label>
                  <Input
                    id="model-cache-read-price"
                    value={modelForm.cacheReadPricePerMillion}
                    onChange={(e) =>
                      setModelForm((m) => ({ ...m, cacheReadPricePerMillion: e.target.value }))
                    }
                    placeholder="1.25"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="model-cache-write-price">{t('models:fieldCacheWritePrice')}</Label>
                  <Input
                    id="model-cache-write-price"
                    value={modelForm.cacheWritePricePerMillion}
                    onChange={(e) =>
                      setModelForm((m) => ({ ...m, cacheWritePricePerMillion: e.target.value }))
                    }
                    placeholder="3.75"
                  />
                </div>
                <div className="flex items-end justify-end">
                  <Button
                    type="button"
                    size="sm"
                    disabled={createModelMutation.isPending}
                    onClick={() => createModelMutation.mutate()}
                  >
                    {t('models:addModelButton')}
                  </Button>
                </div>
              </div>
            </CardContent>
          )}
        </Card>
      </div>
    </div>
  );
}
