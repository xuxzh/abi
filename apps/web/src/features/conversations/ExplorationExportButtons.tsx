import type {
  AnalysisPresentation,
  ExplorationQueryResultReadResponse,
} from '@abi/shared';
import type { TFunction } from 'i18next';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Download, FileText } from 'lucide-react';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui';
import { ApiClientError, StaleSessionError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import {
  EXPLORATION_SOURCES_QUERY_KEY,
  fetchAuthorizedExplorationSources,
} from './exploration-api';
import {
  exportExplorationCsv,
  exportExplorationMarkdown,
  triggerBrowserDownload,
} from './exploration-export-api';
import type {
  RenderPresentationActions,
  RenderTableActions,
} from './exploration-slots';

function formatExportError(
  error: unknown,
  t: TFunction<'conversations'>,
): string | null {
  if (error instanceof StaleSessionError) return null;
  if (error instanceof ApiClientError) {
    if (error.status === 429) {
      if (error.retryAfterSeconds) {
        return t('exportRateLimitedWithRetry', { seconds: error.retryAfterSeconds });
      }
      return t('exportRateLimited');
    }
    return error.message || t('exportFailed');
  }
  return t('exportFailed');
}

function TableCsvExportButton({
  resultId,
  dataSourceId,
  truncatedHint,
}: {
  readonly resultId: string;
  readonly dataSourceId: string | null;
  readonly truncatedHint: boolean;
}) {
  const { t } = useTranslation('conversations');
  const canExport = useAuthStore((state) =>
    Boolean(state.user?.permissions.includes('export.use')),
  );
  const { data: sources } = useQuery({
    queryKey: EXPLORATION_SOURCES_QUERY_KEY,
    queryFn: ({ signal }) => fetchAuthorizedExplorationSources(signal),
    enabled: false,
  });
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [didExportTruncated, setDidExportTruncated] = useState(false);

  const source = dataSourceId ? sources?.find((ds) => ds.id === dataSourceId) : undefined;
  const allowExport = source ? source.allowExport : true;

  if (!canExport || !allowExport) {
    return null;
  }

  async function handleClick() {
    setBusy(true);
    setErrorText(null);
    setDidExportTruncated(false);
    try {
      const download = await exportExplorationCsv(resultId);
      triggerBrowserDownload(download.blob, download.filename);
      if (download.exportMeta.truncated || truncatedHint) {
        setDidExportTruncated(true);
      }
    } catch (err) {
      setErrorText(formatExportError(err, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-6 px-2 text-[11px]"
        disabled={busy}
        onClick={() => {
          void handleClick();
        }}
        data-testid="export-csv-button"
      >
        <Download className="h-3 w-3" aria-hidden="true" />
        {busy ? t('exporting') : t('exportCsv')}
      </Button>
      {didExportTruncated && (
        <span className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-400">
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          {t('exportTruncatedNotice')}
        </span>
      )}
      {errorText && (
        <span role="alert" className="text-[11px] text-destructive">
          {errorText}
        </span>
      )}
    </div>
  );
}

function PresentationMarkdownExportButton({
  presentation,
  resultsById,
}: {
  readonly presentation: AnalysisPresentation;
  readonly resultsById: ReadonlyMap<string, ExplorationQueryResultReadResponse>;
}) {
  const { t } = useTranslation('conversations');
  const canExport = useAuthStore((state) =>
    Boolean(state.user?.permissions.includes('export.use')),
  );
  const { data: sources } = useQuery({
    queryKey: EXPLORATION_SOURCES_QUERY_KEY,
    queryFn: ({ signal }) => fetchAuthorizedExplorationSources(signal),
    enabled: false,
  });
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [didExportTruncated, setDidExportTruncated] = useState(false);

  const referencedSourceIds = new Set<string>(presentation.disclosures.dataSourceIds);
  for (const res of resultsById.values()) {
    if (res.result.dataSourceId) {
      referencedSourceIds.add(res.result.dataSourceId);
    }
  }
  const hasDisallowedSource =
    sources !== undefined &&
    Array.from(referencedSourceIds).some((dsId) => {
      const found = sources.find((ds) => ds.id === dsId);
      return found ? !found.allowExport : false;
    });

  if (!canExport || hasDisallowedSource) {
    return null;
  }

  async function handleClick() {
    setBusy(true);
    setErrorText(null);
    setDidExportTruncated(false);
    try {
      const download = await exportExplorationMarkdown({ presentationId: presentation.id });
      triggerBrowserDownload(download.blob, download.filename);
      if (download.exportMeta.truncated) {
        setDidExportTruncated(true);
      }
    } catch (err) {
      setErrorText(formatExportError(err, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 px-2 text-xs"
        disabled={busy}
        onClick={() => {
          void handleClick();
        }}
        data-testid="export-markdown-button"
      >
        <FileText className="h-3 w-3" aria-hidden="true" />
        {busy ? t('exporting') : t('exportMarkdown')}
      </Button>
      {didExportTruncated && (
        <span className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-400">
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          {t('exportTruncatedNotice')}
        </span>
      )}
      {errorText && (
        <span role="alert" className="text-[11px] text-destructive">
          {errorText}
        </span>
      )}
    </div>
  );
}

/**
 * Provides #47 slot renderers that mount controlled CSV / Markdown export buttons
 * onto exploration presentations and tables without rewriting workbench components.
 * Capability projection controls visibility; the server enforces live authorization.
 */
export function useExplorationExportSlots(): {
  readonly renderPresentationActions: RenderPresentationActions;
  readonly renderTableActions: RenderTableActions;
} {
  const renderPresentationActions = useCallback<RenderPresentationActions>(
    ({ presentation, resultsById }) => (
      <PresentationMarkdownExportButton
        presentation={presentation}
        resultsById={resultsById}
      />
    ),
    [],
  );

  const renderTableActions = useCallback<RenderTableActions>(
    ({ resultId, result, truncated }) => (
      <TableCsvExportButton
        resultId={resultId}
        dataSourceId={result.dataSourceId}
        truncatedHint={truncated}
      />
    ),
    [],
  );

  return { renderPresentationActions, renderTableActions };
}
