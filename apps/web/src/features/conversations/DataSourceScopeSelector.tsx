import type {
  DataSourceScope,
  DataSourceScopeMode,
  DataSourceSummary,
} from '@abi/shared';
import { Database } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Alert, Label } from '@/components/ui';

interface DataSourceScopeSelectorProps {
  readonly canUseDataSources: boolean;
  readonly authorizedSources: readonly DataSourceSummary[];
  readonly sourcesLoaded: boolean;
  readonly scope: DataSourceScope;
  readonly disabled?: boolean;
  readonly onChange: (nextScope: DataSourceScope) => void;
}

/**
 * Per-turn data source scope selector (ADR 0005 Q1).
 * Hidden entirely when the user lacks `data_source.use` so plain Q&A matches M3.
 */
export function DataSourceScopeSelector({
  canUseDataSources,
  authorizedSources,
  sourcesLoaded,
  scope,
  disabled = false,
  onChange,
}: DataSourceScopeSelectorProps) {
  const { t } = useTranslation('conversations');

  if (!canUseDataSources) {
    return null;
  }

  const hasSources = authorizedSources.length > 0;
  const singleTargetMissing =
    sourcesLoaded &&
    scope.mode === 'single' &&
    !authorizedSources.some((ds) => ds.id === scope.dataSourceId);
  const authorizedAllEmpty = sourcesLoaded && scope.mode === 'authorized_all' && !hasSources;

  // Avoid flashing business source options before authorized sources finish loading,
  // and hide them when the user has zero active granted sources (unless a prior scope was revoked).
  if (!sourcesLoaded && scope.mode === 'none') {
    return null;
  }
  if (sourcesLoaded && !hasSources && scope.mode === 'none') {
    return null;
  }

  function handleModeChange(nextMode: DataSourceScopeMode) {
    if (nextMode === 'none') {
      onChange({ mode: 'none' });
      return;
    }
    if (nextMode === 'authorized_all') {
      onChange({ mode: 'authorized_all' });
      return;
    }
    const fallbackId =
      scope.mode === 'single' && authorizedSources.some((ds) => ds.id === scope.dataSourceId)
        ? scope.dataSourceId
        : authorizedSources[0]?.id;
    if (fallbackId) {
      onChange({ mode: 'single', dataSourceId: fallbackId });
    }
  }

  function handleSourceChange(dataSourceId: string) {
    if (!dataSourceId) return;
    onChange({ mode: 'single', dataSourceId });
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Label
          htmlFor="conversation-scope-mode-select"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground"
        >
          <Database className="h-3.5 w-3.5" aria-hidden="true" />
          {t('scopeLabel')}
        </Label>
        <select
          id="conversation-scope-mode-select"
          value={scope.mode}
          disabled={disabled}
          onChange={(event) => handleModeChange(event.target.value as DataSourceScopeMode)}
          className="h-8 rounded-sm border border-border bg-background px-2 text-xs text-foreground disabled:opacity-50"
        >
          <option value="none">{t('scopeModeNone')}</option>
          {(hasSources || scope.mode === 'single') && (
            <option value="single" disabled={!hasSources}>
              {t('scopeModeSingle')}
            </option>
          )}
          {(hasSources || scope.mode === 'authorized_all') && (
            <option value="authorized_all" disabled={!hasSources}>
              {t('scopeModeAuthorizedAll')}
            </option>
          )}
        </select>

        {scope.mode === 'single' && (
          <select
            id="conversation-scope-source-select"
            aria-label={t('scopeDataSourcePlaceholder')}
            value={singleTargetMissing ? '' : scope.dataSourceId}
            disabled={disabled || !hasSources}
            onChange={(event) => handleSourceChange(event.target.value)}
            className="h-8 rounded-sm border border-border bg-background px-2 text-xs text-foreground disabled:opacity-50"
          >
            {singleTargetMissing && (
              <option value="">{t('scopeDataSourcePlaceholder')}</option>
            )}
            {authorizedSources.map((ds) => (
              <option key={ds.id} value={ds.id}>
                {`${ds.name} (${t(`egressPolicy_${ds.egressPolicy}`)})`}
              </option>
            ))}
          </select>
        )}
      </div>

      {(singleTargetMissing || authorizedAllEmpty) && (
        <Alert variant="destructive" className="py-2 text-xs">
          {t('scopeRevokedWarning')}
        </Alert>
      )}
    </div>
  );
}
