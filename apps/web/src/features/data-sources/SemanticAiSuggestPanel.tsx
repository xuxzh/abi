import type { GenerateSemanticSuggestionsResponse } from '@abi/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Label } from '@/components/ui';
import { ApiClientError } from '@/lib/http';
import {
  fetchSemanticSuggestionModels,
  generateSemanticSuggestions,
  semanticSuggestionModelsQueryKey,
} from './semantics-api';

const SELECT_CLASS_NAME =
  'flex h-9 w-full rounded-sm border border-input bg-card px-3 py-1 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function SemanticAiSuggestPanel({
  dataSourceId,
  onGenerated,
}: {
  dataSourceId: string;
  onGenerated: (result: GenerateSemanticSuggestionsResponse) => void;
}) {
  const { t } = useTranslation(['dataSources']);
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [lastResult, setLastResult] = useState<GenerateSemanticSuggestionsResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const modelsQuery = useQuery({
    queryKey: semanticSuggestionModelsQueryKey(dataSourceId),
    queryFn: ({ signal }) => fetchSemanticSuggestionModels(dataSourceId, signal),
  });

  const models = modelsQuery.data?.items ?? [];

  useEffect(() => {
    if (models.length === 0) {
      setSelectedModelId('');
      return;
    }
    if (selectedModelId && models.some((m) => m.id === selectedModelId)) {
      return;
    }
    const preferred =
      (modelsQuery.data?.defaultModelId &&
        models.find((m) => m.id === modelsQuery.data?.defaultModelId)?.id) ??
      models[0]!.id;
    setSelectedModelId(preferred);
  }, [models, modelsQuery.data?.defaultModelId, selectedModelId]);

  const generateMutation = useMutation({
    mutationFn: () => generateSemanticSuggestions(dataSourceId, { modelId: selectedModelId }),
    onSuccess: (result) => {
      setErrorMessage(null);
      setLastResult(result);
      onGenerated(result);
    },
    onError: (err) => {
      setLastResult(null);
      setErrorMessage(extractErrorMessage(err));
    },
  });

  return (
    <div className="space-y-2 rounded-sm border border-border bg-muted/20 p-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="flex-1 space-y-1">
          <Label htmlFor="sem-ai-model-select">{t('dataSources:semanticsAiModelLabel')}</Label>
          <select
            id="sem-ai-model-select"
            className={SELECT_CLASS_NAME}
            value={selectedModelId}
            disabled={modelsQuery.isLoading || models.length === 0 || generateMutation.isPending}
            onChange={(e) => setSelectedModelId(e.target.value)}
          >
            {models.length === 0 ? (
              <option value="">{t('dataSources:semanticsAiNoModels')}</option>
            ) : (
              models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName} ({m.providerName})
                </option>
              ))
            )}
          </select>
        </div>
        <Button
          type="button"
          size="sm"
          disabled={!selectedModelId || generateMutation.isPending}
          onClick={() => generateMutation.mutate()}
        >
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          {generateMutation.isPending
            ? t('dataSources:semanticsAiGenerating')
            : t('dataSources:semanticsAiGenerateButton')}
        </Button>
      </div>

      <p className="text-xs text-muted-foreground">{t('dataSources:semanticsAiSafetyNote')}</p>

      {modelsQuery.isError && (
        <Alert variant="destructive">{extractErrorMessage(modelsQuery.error)}</Alert>
      )}
      {errorMessage && <Alert variant="destructive">{errorMessage}</Alert>}
      {lastResult && (
        <Alert className="border-success/40 bg-success/10 text-foreground text-xs">
          <div className="space-y-1">
            <p className="font-medium text-success">
              {t('dataSources:semanticsAiResultSummary', {
                created: lastResult.createdCount,
                updated: lastResult.updatedDraftCount,
                skippedConfirmed: lastResult.skippedConfirmedCount,
                rejected: lastResult.rejectedOutOfScopeCount,
              })}
            </p>
            {lastResult.usage.usageAvailable && (
              <p className="text-muted-foreground">
                {t('dataSources:semanticsAiUsageSummary', {
                  inputTokens: lastResult.usage.inputTokens ?? 0,
                  outputTokens: lastResult.usage.outputTokens ?? 0,
                  cost: lastResult.usage.estimatedCost
                    ? `${lastResult.usage.estimatedCost} ${lastResult.usage.currency}`
                    : t('dataSources:semanticsAiCostUnknown'),
                })}
              </p>
            )}
          </div>
        </Alert>
      )}
    </div>
  );
}
