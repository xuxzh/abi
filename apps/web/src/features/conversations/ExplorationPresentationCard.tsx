import type {
  AnalysisKpiCardsBlock,
  AnalysisPresentation,
  AnalysisTableBlock,
  ControlledQueryCellValue,
  ExplorationQueryResultMeta,
  ExplorationQueryResultReadResponse,
  ExplorationTruncationReason,
  ExplorationUnavailableReason,
} from '@abi/shared';
import { useQueries } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Maximize2,
  Minimize2,
  ShieldAlert,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Badge, Button } from '@/components/ui';
import { cn } from '@/lib/cn';
import { ExplorationChart } from './ExplorationChart';
import { explorationResultQueryKey, fetchExplorationResult } from './exploration-api';
import {
  compareCellValues,
  formatExplorationCell,
  isNumericLogicalType,
} from './exploration-format';
import type {
  RenderPresentationActions,
  RenderTableActions,
} from './exploration-slots';

export function collectPresentationResultIds(presentation: AnalysisPresentation): string[] {
  const ids = new Set<string>();
  for (const id of presentation.validatedResultIds) {
    ids.add(id);
  }
  for (const block of presentation.blocks) {
    if (block.type === 'kpi_cards') {
      for (const item of block.items) ids.add(item.resultId);
    } else {
      ids.add(block.resultId);
    }
  }
  return Array.from(ids);
}

/**
 * Determines whether a presentation should show a compact inline summary card
 * with a prominent expand-to-workspace button rather than rendering every block inline.
 */
export function isComplexPresentation(presentation: AnalysisPresentation): boolean {
  if (presentation.blocks.length >= 2) return true;
  for (const block of presentation.blocks) {
    if (block.type === 'table' && block.columns.length >= 6) return true;
  }
  return false;
}

function getTruncationMessageKey(reason: ExplorationTruncationReason | null): string {
  switch (reason) {
    case 'row_limit':
      return 'disclosureTruncatedRowLimit';
    case 'byte_limit':
      return 'disclosureTruncatedByteLimit';
    case 'source_limit':
    default:
      return 'disclosureTruncatedSource';
  }
}

function getUnavailableMessageKey(reason: ExplorationUnavailableReason): string {
  return `resultUnavailable_${reason}`;
}

function RedactedResultPlaceholder({
  result,
  reason,
}: {
  readonly result: Extract<ExplorationQueryResultReadResponse, { availability: 'redacted' }>['result'];
  readonly reason: ExplorationUnavailableReason;
}) {
  const { t } = useTranslation('conversations');
  return (
    <Alert
      variant="destructive"
      className="space-y-1 text-xs"
      data-testid="exploration-result-redacted"
      data-redacted-reason={reason}
    >
      <div className="flex flex-wrap items-center gap-2 font-medium">
        <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{t('resultRedactedTitle')}</span>
        <Badge variant="outline" className="text-[11px]">
          {result.dataSourceName}
        </Badge>
      </div>
      <p>{t(getUnavailableMessageKey(reason))}</p>
    </Alert>
  );
}

function KpiCardsSection({
  block,
  resultsById,
}: {
  readonly block: AnalysisKpiCardsBlock;
  readonly resultsById: ReadonlyMap<string, ExplorationQueryResultReadResponse>;
}) {
  const { t } = useTranslation('conversations');

  return (
    <div className="space-y-2">
      {block.title && <h4 className="text-xs font-semibold text-foreground">{block.title}</h4>}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {block.items.map((item) => {
          const read = resultsById.get(item.resultId);
          if (!read) {
            return (
              <div
                key={item.id}
                className="rounded-sm border border-border bg-muted/20 p-3 text-xs text-muted-foreground"
              >
                <div className="font-medium">{item.label}</div>
                <div className="mt-1">{t('resultLoading')}</div>
              </div>
            );
          }
          if (read.availability === 'redacted') {
            return (
              <div
                key={item.id}
                className="rounded-sm border border-destructive/40 bg-destructive/5 p-3 text-xs"
                data-testid="exploration-kpi-redacted"
              >
                <div className="font-medium text-muted-foreground">{item.label}</div>
                <div className="mt-1 text-destructive">{t('resultRedactedTitle')}</div>
              </div>
            );
          }

          const colIdx = read.result.columns.findIndex((c) => c.name === item.column);
          const colMeta = colIdx >= 0 ? read.result.columns[colIdx] : undefined;
          const rawValue = colIdx >= 0 ? (read.rows[0]?.[colIdx] ?? null) : null;
          const formatted =
            colMeta && rawValue !== null
              ? formatExplorationCell(rawValue, colMeta.logicalType, item.format ?? 'auto')
              : rawValue === null
                ? '—'
                : String(rawValue);

          return (
            <div
              key={item.id}
              className="rounded-sm border border-border bg-background p-3"
              data-testid="exploration-kpi-card"
            >
              <div className="text-xs text-muted-foreground">{item.label}</div>
              <div className="mt-1 flex flex-wrap items-baseline gap-1">
                <span className="font-mono text-lg font-semibold tabular-nums text-foreground">
                  {formatted}
                </span>
                {item.unit && (
                  <span className="text-xs text-muted-foreground">{item.unit}</span>
                )}
              </div>
              {item.comparisonNote && (
                <div className="mt-1 text-[11px] text-muted-foreground">{item.comparisonNote}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ResultTableSection({
  presentation,
  block,
  result,
  rows,
  renderTableActions,
}: {
  readonly presentation: AnalysisPresentation;
  readonly block: AnalysisTableBlock;
  readonly result: ExplorationQueryResultMeta;
  readonly rows: readonly (readonly ControlledQueryCellValue[])[];
  readonly renderTableActions?: RenderTableActions;
}) {
  const { t } = useTranslation('conversations');
  const [sortCol, setSortCol] = useState<string | null>(block.defaultSort?.column ?? null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(block.defaultSort?.direction ?? 'asc');
  const [page, setPage] = useState(1);

  const pageSize = block.pageSize ?? 20;

  const columnDefs = useMemo(() => {
    const idxMap = new Map<string, number>();
    result.columns.forEach((col, i) => idxMap.set(col.name, i));
    return block.columns.map((colDef) => {
      const idx = idxMap.get(colDef.column) ?? -1;
      const meta = idx >= 0 ? result.columns[idx] : undefined;
      return {
        ...colDef,
        idx,
        logicalType: meta?.logicalType ?? 'string',
      };
    });
  }, [block.columns, result.columns]);

  const sortedRows = useMemo(() => {
    if (!sortCol) return rows;
    const def = columnDefs.find((c) => c.column === sortCol);
    if (!def || def.idx < 0) return rows;
    const dirMul = sortDir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      return (
        compareCellValues(a[def.idx] ?? null, b[def.idx] ?? null, def.logicalType) * dirMul
      );
    });
  }, [rows, sortCol, sortDir, columnDefs]);

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageRows = sortedRows.slice((safePage - 1) * pageSize, safePage * pageSize);

  function toggleSort(column: string) {
    setPage(1);
    if (sortCol === column) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortCol(column);
      setSortDir('asc');
    }
  }

  return (
    <div className="space-y-2" data-testid="exploration-table-block">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {block.title && <h4 className="text-xs font-semibold text-foreground">{block.title}</h4>}
          {result.truncated && (
            <Badge variant="outline" className="gap-1 border-amber-500/50 text-[11px] text-amber-700 dark:text-amber-400">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              {t('disclosureRows', { count: result.rowCount })}
            </Badge>
          )}
        </div>
        {renderTableActions && (
          <div className="flex flex-wrap items-center gap-1.5" data-testid="exploration-table-actions">
            {renderTableActions({
              presentation,
              blockId: block.id,
              resultId: block.resultId,
              result,
              rowCount: result.rowCount,
              truncated: result.truncated,
            })}
          </div>
        )}
      </div>

      <div className="overflow-x-auto rounded-sm border border-border">
        <table className="w-full border-collapse text-xs">
          <thead className="bg-muted/60">
            <tr>
              {columnDefs.map((col) => {
                const isSorted = sortCol === col.column;
                const numeric = isNumericLogicalType(col.logicalType);
                const align = col.align ?? (numeric ? 'right' : 'left');
                return (
                  <th
                    key={col.column}
                    className={cn(
                      'border-b border-border px-2.5 py-1.5 font-medium whitespace-nowrap text-foreground',
                      align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(col.column)}
                      className={cn(
                        'inline-flex items-center gap-1 hover:text-primary',
                        align === 'right' && 'flex-row-reverse',
                      )}
                    >
                      <span>{col.label ?? col.column}</span>
                      {isSorted &&
                        (sortDir === 'asc' ? (
                          <ArrowUp className="h-3 w-3" aria-hidden="true" />
                        ) : (
                          <ArrowDown className="h-3 w-3" aria-hidden="true" />
                        ))}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {pageRows.length === 0 ? (
              <tr>
                <td
                  colSpan={columnDefs.length}
                  className="px-3 py-4 text-center text-muted-foreground"
                >
                  {t('tableEmptyRows')}
                </td>
              </tr>
            ) : (
              pageRows.map((row, rIdx) => (
                <tr key={rIdx} className="border-b border-border last:border-b-0 hover:bg-muted/30">
                  {columnDefs.map((col) => {
                    const cell = col.idx >= 0 ? (row[col.idx] ?? null) : null;
                    const numeric = isNumericLogicalType(col.logicalType);
                    const align = col.align ?? (numeric ? 'right' : 'left');
                    return (
                      <td
                        key={col.column}
                        className={cn(
                          'px-2.5 py-1.5 whitespace-nowrap',
                          align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left',
                          numeric && 'font-mono tabular-nums',
                        )}
                      >
                        {cell === null ? (
                          <span className="inline-block rounded-sm bg-muted px-1 py-0.5 text-[10px] font-medium italic text-muted-foreground">
                            {t('tableNullLabel')}
                          </span>
                        ) : (
                          formatExplorationCell(cell, col.logicalType, col.format ?? 'auto')
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{t('tablePageInfo', { page: safePage, totalPages, total: sortedRows.length })}</span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-xs"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              {t('tablePrevPage')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-xs"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              {t('tableNextPage')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function SqlDisclosureItem({ result }: { readonly result: ExplorationQueryResultMeta }) {
  const { t } = useTranslation('conversations');
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(result.sqlText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="rounded-sm border border-border bg-muted/20">
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]">
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          className="inline-flex items-center gap-1 font-medium text-foreground hover:text-primary"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>{open ? t('disclosureHideSql') : t('disclosureShowSql')}</span>
          <span className="font-mono font-normal text-muted-foreground">
            ({result.dataSourceName})
          </span>
        </button>
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <span>{t('disclosureRows', { count: result.rowCount })}</span>
          <span>{t('disclosureDuration', { ms: result.durationMs })}</span>
          <Badge variant="outline" className="text-[10px]">
            {t(`egressPolicy_${result.egressPolicyApplied}`)}
          </Badge>
          <Badge variant="secondary" className="text-[10px]">
            {t(`egressDecision_${result.egressDecision}`)}
          </Badge>
          <button
            type="button"
            onClick={handleCopy}
            aria-label={t('disclosureCopySql')}
            className="inline-flex items-center gap-1 rounded-sm px-1 py-0.5 hover:bg-background hover:text-foreground"
          >
            {copied ? (
              <Check className="h-3 w-3" aria-hidden="true" />
            ) : (
              <Copy className="h-3 w-3" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {open && (
        <pre className="overflow-x-auto border-t border-border bg-background p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
          <code>{result.sqlText}</code>
        </pre>
      )}
    </div>
  );
}

interface ExplorationPresentationCardProps {
  readonly presentation: AnalysisPresentation;
  readonly mode: 'inline' | 'workspace';
  readonly isExpandedInWorkspace?: boolean;
  readonly onExpandWorkspace?: () => void;
  readonly onCollapseWorkspace?: () => void;
  readonly renderPresentationActions?: RenderPresentationActions;
  readonly renderTableActions?: RenderTableActions;
}

export function ExplorationPresentationCard({
  presentation,
  mode,
  isExpandedInWorkspace = false,
  onExpandWorkspace,
  onCollapseWorkspace,
  renderPresentationActions,
  renderTableActions,
}: ExplorationPresentationCardProps) {
  const { t } = useTranslation('conversations');
  const resultIds = useMemo(() => collectPresentationResultIds(presentation), [presentation]);

  const resultQueries = useQueries({
    queries: resultIds.map((id) => ({
      queryKey: explorationResultQueryKey(id),
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchExplorationResult(id, signal),
      retry: false,
      staleTime: 30_000,
    })),
  });

  const resultsById = useMemo(() => {
    const map = new Map<string, ExplorationQueryResultReadResponse>();
    resultIds.forEach((id, idx) => {
      const data = resultQueries[idx]?.data;
      if (data) map.set(id, data);
    });
    return map;
  }, [resultIds, resultQueries]);

  const isLoadingAny = resultQueries.some((q) => q.isPending);
  const hasErrorAny = resultQueries.some((q) => q.isError);
  const availableResults = useMemo(
    () =>
      Array.from(resultsById.values())
        .filter((r): r is Extract<ExplorationQueryResultReadResponse, { availability: 'available' }> => r.availability === 'available')
        .map((r) => r.result),
    [resultsById],
  );
  const redactedResults = useMemo(
    () =>
      Array.from(resultsById.values()).filter(
        (r): r is Extract<ExplorationQueryResultReadResponse, { availability: 'redacted' }> =>
          r.availability === 'redacted',
      ),
    [resultsById],
  );

  const sourceNames = useMemo(() => {
    const names = new Set<string>();
    for (const r of resultsById.values()) {
      names.add(r.result.dataSourceName);
    }
    return Array.from(names);
  }, [resultsById]);

  const complex = isComplexPresentation(presentation);
  const showSummaryOnly = mode === 'inline' && complex;

  return (
    <div
      className={cn(
        'space-y-3 rounded-sm border border-border bg-card p-3',
        mode === 'workspace' && 'border-0 p-0',
      )}
      data-testid={mode === 'workspace' ? 'workspace-presentation' : 'inline-presentation-card'}
      data-presentation-id={presentation.id}
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-split pb-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <BarChart3 className="h-4 w-4 text-primary" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-foreground">{presentation.title}</h3>
            <Badge variant="secondary" className="text-[10px]">
              {t('presentationSummaryBadge')}
            </Badge>
            <Badge variant="outline" className="text-[10px]">
              {t('presentationBlocksSummary', { count: presentation.blocks.length })}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
            {presentation.periodLabel && (
              <span>
                {t('disclosurePeriod')}: <strong className="font-medium text-foreground">{presentation.periodLabel}</strong>
              </span>
            )}
            {sourceNames.length > 0 && (
              <span>
                {t('disclosureSource')}: <strong className="font-medium text-foreground">{sourceNames.join(', ')}</strong>
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {renderPresentationActions && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="exploration-presentation-actions">
              {renderPresentationActions({ presentation, resultsById })}
            </div>
          )}
          {mode === 'inline' && !isExpandedInWorkspace && onExpandWorkspace && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={onExpandWorkspace}
            >
              <Maximize2 className="h-3 w-3" aria-hidden="true" />
              {t('presentationExpandWorkspace')}
            </Button>
          )}
          {mode === 'inline' && isExpandedInWorkspace && onCollapseWorkspace && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={onCollapseWorkspace}
            >
              <Minimize2 className="h-3 w-3" aria-hidden="true" />
              {t('presentationCollapseWorkspace')}
            </Button>
          )}
        </div>
      </div>

      {isLoadingAny && resultsById.size === 0 && (
        <p className="text-xs text-muted-foreground">{t('resultLoading')}</p>
      )}
      {hasErrorAny && (
        <Alert variant="destructive" className="text-xs">
          {t('resultLoadFailed')}
        </Alert>
      )}

      {showSummaryOnly ? (
        <div className="space-y-2">
          {redactedResults.length > 0 && (
            <RedactedResultPlaceholder
              result={redactedResults[0]!.result}
              reason={redactedResults[0]!.reason}
            />
          )}
          <div className="flex flex-wrap gap-1.5">
            {presentation.blocks.map((block) => (
              <Badge key={block.id} variant="outline" className="text-[11px]">
                {block.title ??
                  (block.type === 'chart'
                    ? t(`chartType_${block.chartType}`)
                    : block.type)}
              </Badge>
            ))}
          </div>
          {onExpandWorkspace && !isExpandedInWorkspace && (
            <p className="text-xs text-muted-foreground">
              {t('presentationBlocksSummary', { count: presentation.blocks.length })}
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {presentation.blocks.map((block) => {
            if (block.type === 'kpi_cards') {
              return (
                <KpiCardsSection
                  key={block.id}
                  block={block}
                  resultsById={resultsById}
                />
              );
            }

            const read = resultsById.get(block.resultId);
            if (!read) {
              return (
                <p key={block.id} className="text-xs text-muted-foreground">
                  {t('resultLoading')}
                </p>
              );
            }
            if (read.availability === 'redacted') {
              return (
                <RedactedResultPlaceholder
                  key={block.id}
                  result={read.result}
                  reason={read.reason}
                />
              );
            }

            if (block.type === 'table') {
              return (
                <ResultTableSection
                  key={block.id}
                  presentation={presentation}
                  block={block}
                  result={read.result}
                  rows={read.rows}
                  renderTableActions={renderTableActions}
                />
              );
            }

            return (
              <div key={block.id} className="space-y-1.5">
                {block.title && (
                  <h4 className="text-xs font-semibold text-foreground">{block.title}</h4>
                )}
                <ExplorationChart
                  block={block}
                  result={read.result}
                  rows={read.rows}
                  height={mode === 'workspace' ? 320 : 260}
                />
              </div>
            );
          })}
        </div>
      )}

      {/* Disclosure footer: metrics, truncation warnings, SQL, caveats */}
      <div className="space-y-2 border-t border-split pt-2 text-[11px] text-muted-foreground">
        {presentation.disclosures.appliedMetricCodes &&
          presentation.disclosures.appliedMetricCodes.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-foreground">{t('disclosureMetrics')}:</span>
              {presentation.disclosures.appliedMetricCodes.map((code) => (
                <Badge key={code} variant="secondary" className="font-mono text-[10px]">
                  {code}
                </Badge>
              ))}
            </div>
          )}

        {presentation.disclosures.notes && (
          <p className="text-muted-foreground">{presentation.disclosures.notes}</p>
        )}

        {availableResults
          .filter((r) => r.truncated)
          .map((r) => (
            <Alert key={`trunc-${r.id}`} className="py-1.5 text-[11px]">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t(getTruncationMessageKey(r.truncationReason))}</span>
            </Alert>
          ))}

        {availableResults.map((r) => (
          <SqlDisclosureItem key={`sql-${r.id}`} result={r} />
        ))}

        {presentation.caveats.length > 0 && (
          <div className="space-y-0.5 rounded-sm bg-muted/30 px-2.5 py-1.5">
            <div className="font-medium text-foreground">{t('disclosureCaveatsTitle')}</div>
            <ul className="list-disc space-y-0.5 pl-4">
              {presentation.caveats.map((caveat, idx) => (
                <li key={idx}>{caveat}</li>
              ))}
            </ul>
          </div>
        )}

        <p className="text-[11px] italic text-muted-foreground">
          {t('disclosureCorrelationNote')}
        </p>
      </div>
    </div>
  );
}
