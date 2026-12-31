import {
  COLUMN_EGRESS_MODES,
  COLUMN_MASKING_RULES,
  DEFAULT_COLUMN_MASKING_RULE,
  isSensitiveColumnName,
  type ApprovedScopeColumnRef,
  type ApprovedScopeColumnUpdate,
  type ColumnEgressMode,
  type ColumnMaskingRule,
  type DataSourceSummary,
  type SnapshotColumn,
  type SnapshotTable,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  Save,
  ShieldAlert,
  Table2,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Badge, Button, Input, Separator } from '@/components/ui';
import { ApiClientError } from '@/lib/http';
import {
  DATA_SOURCES_QUERY_KEY,
  dataSourceRawSchemaQueryKey,
  fetchRawSchemaWithScope,
  syncDataSourceSchema,
  updateApprovedScope,
} from './data-sources-api';

function refKey(ref: ApprovedScopeColumnRef): string {
  return JSON.stringify([ref.database, ref.schema, ref.table, ref.column]);
}

function tableKey(table: Pick<SnapshotTable, 'database' | 'schema' | 'name'>): string {
  return JSON.stringify([table.database, table.schema, table.name]);
}

function formatRef(ref: ApprovedScopeColumnRef): string {
  return `${ref.database}.${ref.schema}.${ref.table}.${ref.column}`;
}

function isColumnSensitive(column: SnapshotColumn): boolean {
  return Boolean(column.isSensitive) || isSensitiveColumnName(column.name);
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

const COMPACT_SELECT_CLASS_NAME =
  'h-7 rounded-sm border border-input bg-card px-2 py-0.5 text-xs text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

interface DraftScopeEntry extends ApprovedScopeColumnRef {
  egressMode: ColumnEgressMode;
  maskingRule: ColumnMaskingRule | null;
}

export interface DataSourceSchemaScopeTabProps {
  readonly dataSource: DataSourceSummary;
}

export function DataSourceSchemaScopeTab({ dataSource }: DataSourceSchemaScopeTabProps) {
  const { t } = useTranslation(['dataSources', 'common']);
  const queryClient = useQueryClient();

  const [filterText, setFilterText] = useState('');
  const [expandedTables, setExpandedTables] = useState<Set<string>>(() => new Set());
  const [draftSelection, setDraftSelection] = useState<Map<string, DraftScopeEntry>>(
    () => new Map(),
  );
  const [isDirty, setIsDirty] = useState(false);
  const [initializedForSourceId, setInitializedForSourceId] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);

  const rawQueryKey = dataSourceRawSchemaQueryKey(dataSource.id);
  const rawQuery = useQuery({
    queryKey: rawQueryKey,
    queryFn: ({ signal }) => fetchRawSchemaWithScope(dataSource.id, signal),
  });

  const serverData = rawQuery.data;
  const snapshot = serverData?.snapshot ?? null;
  const approvedColumns = useMemo(
    () => serverData?.approvedColumns ?? [],
    [serverData?.approvedColumns],
  );
  const driftedEntries = useMemo(
    () => serverData?.driftedEntries ?? [],
    [serverData?.driftedEntries],
  );

  // Sync local draft from server when data source switches or server refreshes without unsaved edits.
  useEffect(() => {
    if (!serverData) return;
    if (initializedForSourceId !== dataSource.id || !isDirty) {
      const next = new Map<string, DraftScopeEntry>();
      for (const entry of serverData.approvedColumns) {
        const draftEntry: DraftScopeEntry = {
          database: entry.database,
          schema: entry.schema,
          table: entry.table,
          column: entry.column,
          egressMode: entry.egressMode,
          maskingRule: entry.maskingRule,
        };
        next.set(refKey(draftEntry), draftEntry);
      }
      setDraftSelection(next);
      setIsDirty(false);
      setInitializedForSourceId(dataSource.id);

      if (initializedForSourceId !== dataSource.id && serverData.snapshot) {
        const initialExpanded = new Set<string>();
        for (const table of serverData.snapshot.tables) {
          initialExpanded.add(tableKey(table));
        }
        setExpandedTables(initialExpanded);
      }
    }
  }, [dataSource.id, initializedForSourceId, isDirty, serverData]);

  // Expand newly synced tables automatically when transitioning from no snapshot to snapshot.
  useEffect(() => {
    if (!snapshot || expandedTables.size > 0) return;
    const nextExpanded = new Set<string>();
    for (const table of snapshot.tables) {
      nextExpanded.add(tableKey(table));
    }
    setExpandedTables(nextExpanded);
  }, [snapshot, expandedTables.size]);

  const syncMutation = useMutation({
    mutationFn: () => syncDataSourceSchema(dataSource.id),
    onSuccess: (nextSnapshot) => {
      setFeedbackError(null);
      setFeedbackSuccess(
        t('dataSources:scopeSyncSuccess', {
          tables: nextSnapshot.tables.length,
        }),
      );
      setExpandedTables((prev) => {
        if (prev.size > 0) return prev;
        return new Set(nextSnapshot.tables.map((table) => tableKey(table)));
      });
      void queryClient.invalidateQueries({ queryKey: rawQueryKey });
      void queryClient.invalidateQueries({ queryKey: DATA_SOURCES_QUERY_KEY });
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  const saveMutation = useMutation({
    mutationFn: (columns: ApprovedScopeColumnUpdate[]) =>
      updateApprovedScope(dataSource.id, columns),
    onSuccess: (saved) => {
      setFeedbackError(null);
      setFeedbackSuccess(
        t('dataSources:scopeSaveSuccess', { count: saved.entries.length }),
      );
      const next = new Map<string, DraftScopeEntry>();
      for (const entry of saved.entries) {
        const draftEntry: DraftScopeEntry = {
          database: entry.database,
          schema: entry.schema,
          table: entry.table,
          column: entry.column,
          egressMode: entry.egressMode,
          maskingRule: entry.maskingRule,
        };
        next.set(refKey(draftEntry), draftEntry);
      }
      setDraftSelection(next);
      setIsDirty(false);
      void queryClient.invalidateQueries({ queryKey: rawQueryKey });
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  const driftedKeys = useMemo(
    () => new Set(driftedEntries.map((entry) => refKey(entry))),
    [driftedEntries],
  );

  const selectedDriftedEntries = useMemo(
    () => driftedEntries.filter((entry) => draftSelection.has(refKey(entry))),
    [driftedEntries, draftSelection],
  );

  const filteredTablesBySchema = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    const groups = new Map<string, SnapshotTable[]>();
    for (const table of snapshot?.tables ?? []) {
      const tableMatches =
        query.length === 0 ||
        table.name.toLowerCase().includes(query) ||
        table.schema.toLowerCase().includes(query);
      const visibleColumns = tableMatches
        ? table.columns
        : table.columns.filter((column) => column.name.toLowerCase().includes(query));

      if (!tableMatches && visibleColumns.length === 0) {
        continue;
      }

      const list = groups.get(table.schema) ?? [];
      list.push(table);
      groups.set(table.schema, list);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [snapshot, filterText]);

  function toggleColumn(ref: ApprovedScopeColumnRef, sensitive: boolean) {
    const key = refKey(ref);
    setDraftSelection((prev) => {
      const next = new Map(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.set(key, {
          ...ref,
          egressMode: sensitive ? 'block_egress' : 'inherit',
          maskingRule: null,
        });
      }
      return next;
    });
    setIsDirty(true);
    setFeedbackSuccess(null);
  }

  function updateColumnEgressMode(ref: ApprovedScopeColumnRef, egressMode: ColumnEgressMode) {
    const key = refKey(ref);
    setDraftSelection((prev) => {
      const existing = prev.get(key);
      if (!existing) return prev;
      const next = new Map(prev);
      next.set(key, {
        ...existing,
        egressMode,
        maskingRule:
          egressMode === 'masked'
            ? (existing.maskingRule ?? DEFAULT_COLUMN_MASKING_RULE)
            : null,
      });
      return next;
    });
    setIsDirty(true);
    setFeedbackSuccess(null);
  }

  function updateColumnMaskingRule(ref: ApprovedScopeColumnRef, maskingRule: ColumnMaskingRule) {
    const key = refKey(ref);
    setDraftSelection((prev) => {
      const existing = prev.get(key);
      if (!existing || existing.egressMode !== 'masked') return prev;
      const next = new Map(prev);
      next.set(key, {
        ...existing,
        maskingRule,
      });
      return next;
    });
    setIsDirty(true);
    setFeedbackSuccess(null);
  }

  function selectNonSensitiveInTable(table: SnapshotTable) {
    setDraftSelection((prev) => {
      const next = new Map(prev);
      for (const column of table.columns) {
        if (isColumnSensitive(column)) {
          continue;
        }
        const ref: ApprovedScopeColumnRef = {
          database: table.database,
          schema: table.schema,
          table: table.name,
          column: column.name,
        };
        const key = refKey(ref);
        if (!next.has(key)) {
          next.set(key, {
            ...ref,
            egressMode: 'inherit',
            maskingRule: null,
          });
        }
      }
      return next;
    });
    setIsDirty(true);
    setFeedbackSuccess(null);
  }

  function clearTable(table: SnapshotTable) {
    setDraftSelection((prev) => {
      const next = new Map(prev);
      for (const column of table.columns) {
        next.delete(
          refKey({
            database: table.database,
            schema: table.schema,
            table: table.name,
            column: column.name,
          }),
        );
      }
      return next;
    });
    setIsDirty(true);
    setFeedbackSuccess(null);
  }

  function cleanupDriftedEntries() {
    setDraftSelection((prev) => {
      const next = new Map(prev);
      for (const key of driftedKeys) {
        next.delete(key);
      }
      return next;
    });
    setIsDirty(true);
    setFeedbackSuccess(null);
  }

  function removeSingleDrifted(ref: ApprovedScopeColumnRef) {
    const key = refKey(ref);
    setDraftSelection((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    setIsDirty(true);
    setFeedbackSuccess(null);
  }

  function toggleTableExpanded(table: SnapshotTable) {
    const key = tableKey(table);
    setExpandedTables((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  function handleSave() {
    saveMutation.mutate(
      Array.from(draftSelection.values()).map((entry) => ({
        database: entry.database,
        schema: entry.schema,
        table: entry.table,
        column: entry.column,
        egressMode: entry.egressMode,
        maskingRule: entry.egressMode === 'masked' ? entry.maskingRule : null,
      })),
    );
  }

  function handleResetDraft() {
    const next = new Map<string, DraftScopeEntry>();
    for (const entry of approvedColumns) {
      const draftEntry: DraftScopeEntry = {
        database: entry.database,
        schema: entry.schema,
        table: entry.table,
        column: entry.column,
        egressMode: entry.egressMode,
        maskingRule: entry.maskingRule,
      };
      next.set(refKey(draftEntry), draftEntry);
    }
    setDraftSelection(next);
    setIsDirty(false);
    setFeedbackError(null);
    setFeedbackSuccess(null);
  }

  const syncDisabled =
    syncMutation.isPending || dataSource.status !== 'active' || !dataSource.dialectAvailable;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{t('dataSources:scopeSummaryTitle')}</span>
            <Badge variant="outline">
              {t('dataSources:scopeSelectedCount', { count: draftSelection.size })}
            </Badge>
            {isDirty && <Badge variant="warning">{t('dataSources:scopeUnsavedBadge')}</Badge>}
          </div>
          <p className="text-xs text-muted-foreground">
            {snapshot
              ? t('dataSources:scopeLastSynced', {
                  time: new Date(snapshot.fetchedAt).toLocaleString(),
                  fingerprint: snapshot.schemaFingerprint.slice(0, 12),
                })
              : t('dataSources:scopeNeverSynced')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={syncDisabled}
            onClick={() => syncMutation.mutate()}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${syncMutation.isPending ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            {syncMutation.isPending ? t('dataSources:scopeSyncing') : t('dataSources:scopeSyncButton')}
          </Button>
          {isDirty && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={saveMutation.isPending}
              onClick={handleResetDraft}
            >
              {t('common:cancel')}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            disabled={!isDirty || saveMutation.isPending}
            onClick={handleSave}
          >
            <Save className="h-3.5 w-3.5" aria-hidden="true" />
            {saveMutation.isPending ? t('dataSources:saving') : t('dataSources:scopeSaveButton')}
          </Button>
        </div>
      </div>

      <p className="text-xs text-muted-foreground">{t('dataSources:scopeDefaultDenyHint')}</p>

      {dataSource.egressPolicy === 'metadata_only' && (
        <Alert className="border-warning/40 bg-warning/10 text-xs text-warning">
          {t('dataSources:scopeEgressMetadataOnlyNotice')}
        </Alert>
      )}

      {dataSource.status !== 'active' && (
        <Alert className="border-warning/40 bg-warning/10 text-xs text-warning">
          {t('dataSources:scopeDisabledNotice')}
        </Alert>
      )}

      {feedbackError && <Alert variant="destructive">{feedbackError}</Alert>}
      {feedbackSuccess && (
        <Alert className="border-success/40 bg-success/10 text-success">{feedbackSuccess}</Alert>
      )}

      {rawQuery.isLoading ? (
        <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
      ) : rawQuery.isError ? (
        <Alert variant="destructive">{extractErrorMessage(rawQuery.error)}</Alert>
      ) : (
        <>
          {snapshot?.truncated && (
            <Alert className="border-warning/40 bg-warning/10 text-xs text-warning">
              {t('dataSources:scopeTruncatedWarning')}
            </Alert>
          )}

          {selectedDriftedEntries.length > 0 && (
            <Alert variant="destructive" className="space-y-2">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>
                    {t('dataSources:scopeDriftWarningTitle', {
                      count: selectedDriftedEntries.length,
                    })}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={cleanupDriftedEntries}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('dataSources:scopeCleanupDriftButton')}
                </Button>
              </div>
              <p className="text-xs opacity-90">{t('dataSources:scopeDriftWarningDescription')}</p>
              <ul className="space-y-1">
                {selectedDriftedEntries.map((entry) => (
                  <li
                    key={refKey(entry)}
                    className="flex items-center justify-between gap-2 rounded-sm bg-card/60 px-2 py-1 text-xs"
                  >
                    <span className="truncate font-mono text-foreground">{formatRef(entry)}</span>
                    <div className="flex shrink-0 items-center gap-2">
                      <Badge variant="destructive">
                        {entry.driftStatus === 'missing_table'
                          ? t('dataSources:scopeDriftMissingTable')
                          : t('dataSources:scopeDriftMissingColumn')}
                      </Badge>
                      <button
                        type="button"
                        onClick={() => removeSingleDrifted(entry)}
                        className="text-xs underline hover:no-underline"
                      >
                        {t('dataSources:scopeRemoveDriftedItem')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </Alert>
          )}

          {!snapshot ? (
            <div className="rounded-sm border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
              {t('dataSources:scopeEmptySnapshot')}
            </div>
          ) : (
            <>
              <Separator />
              <Input
                type="text"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder={t('dataSources:scopeSearchPlaceholder')}
                aria-label={t('dataSources:scopeSearchPlaceholder')}
              />

              {filteredTablesBySchema.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {t('dataSources:scopeNoMatchingObjects')}
                </p>
              ) : (
                <div className="space-y-4">
                  {filteredTablesBySchema.map(([schemaName, tables]) => (
                    <div key={schemaName} className="space-y-2">
                      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        <span>{schemaName}</span>
                        <Badge variant="outline">{tables.length}</Badge>
                      </div>

                      <div className="space-y-2">
                        {tables.map((table) => {
                          const tKey = tableKey(table);
                          const isExpanded = expandedTables.has(tKey);
                          const selectedCount = table.columns.filter((col) =>
                            draftSelection.has(
                              refKey({
                                database: table.database,
                                schema: table.schema,
                                table: table.name,
                                column: col.name,
                              }),
                            ),
                          ).length;

                          return (
                            <div
                              key={tKey}
                              className="overflow-hidden rounded-sm border border-border bg-card"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/30 px-3 py-2">
                                <button
                                  type="button"
                                  onClick={() => toggleTableExpanded(table)}
                                  className="flex min-w-0 items-center gap-2 text-left text-sm font-medium"
                                >
                                  {isExpanded ? (
                                    <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                  ) : (
                                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                  )}
                                  <Table2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                                  <span className="truncate font-mono">{table.name}</span>
                                  <Badge variant="outline">{table.type}</Badge>
                                  <span className="text-xs font-normal text-muted-foreground">
                                    {selectedCount}/{table.columns.length}
                                  </span>
                                </button>

                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => selectNonSensitiveInTable(table)}
                                  >
                                    {t('dataSources:scopeSelectAllSkipSensitive')}
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    disabled={selectedCount === 0}
                                    onClick={() => clearTable(table)}
                                  >
                                    {t('dataSources:scopeClearTable')}
                                  </Button>
                                </div>
                              </div>

                              {isExpanded && (
                                <div className="divide-y divide-border">
                                  {table.columns.map((column) => {
                                    const ref: ApprovedScopeColumnRef = {
                                      database: table.database,
                                      schema: table.schema,
                                      table: table.name,
                                      column: column.name,
                                    };
                                    const draftEntry = draftSelection.get(refKey(ref));
                                    const checked = draftEntry !== undefined;
                                    const sensitive = isColumnSensitive(column);
                                    const checkboxLabel = `${table.name}.${column.name}`;

                                    return (
                                      <div
                                        key={column.name}
                                        className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm hover:bg-muted/20"
                                      >
                                        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                                          <input
                                            type="checkbox"
                                            aria-label={checkboxLabel}
                                            checked={checked}
                                            onChange={() => toggleColumn(ref, sensitive)}
                                            className="h-4 w-4 rounded-sm border-input accent-primary"
                                          />
                                          <div className="min-w-0">
                                            <div className="flex flex-wrap items-center gap-2">
                                              <span className="font-mono text-xs font-medium text-foreground">
                                                {column.name}
                                              </span>
                                              <span className="font-mono text-xs text-muted-foreground">
                                                {column.nativeType ?? column.dataType}
                                              </span>
                                              {sensitive && (
                                                <Badge variant="warning" className="gap-1">
                                                  <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                                                  {t('dataSources:scopeSensitiveBadge')}
                                                </Badge>
                                              )}
                                            </div>
                                            {column.comment && (
                                              <p className="truncate text-xs text-muted-foreground">
                                                {column.comment}
                                              </p>
                                            )}
                                          </div>
                                        </label>

                                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                                          {checked && draftEntry && (
                                            <>
                                              <select
                                                aria-label={t('dataSources:scopeColumnEgressModeLabel', {
                                                  column: checkboxLabel,
                                                })}
                                                className={COMPACT_SELECT_CLASS_NAME}
                                                value={draftEntry.egressMode}
                                                onChange={(e) =>
                                                  updateColumnEgressMode(
                                                    ref,
                                                    e.target.value as ColumnEgressMode,
                                                  )
                                                }
                                              >
                                                {COLUMN_EGRESS_MODES.map((mode) => (
                                                  <option
                                                    key={mode}
                                                    value={mode}
                                                    disabled={
                                                      dataSource.egressPolicy === 'metadata_only' &&
                                                      mode === 'masked'
                                                    }
                                                  >
                                                    {mode === 'inherit'
                                                      ? t('dataSources:columnEgressInherit')
                                                      : mode === 'masked'
                                                        ? t('dataSources:columnEgressMasked')
                                                        : t('dataSources:columnEgressBlock')}
                                                  </option>
                                                ))}
                                              </select>

                                              {draftEntry.egressMode === 'masked' && (
                                                <select
                                                  aria-label={t('dataSources:scopeColumnMaskingRuleLabel', {
                                                    column: checkboxLabel,
                                                  })}
                                                  className={COMPACT_SELECT_CLASS_NAME}
                                                  value={draftEntry.maskingRule ?? DEFAULT_COLUMN_MASKING_RULE}
                                                  onChange={(e) =>
                                                    updateColumnMaskingRule(
                                                      ref,
                                                      e.target.value as ColumnMaskingRule,
                                                    )
                                                  }
                                                >
                                                  {COLUMN_MASKING_RULES.map((rule) => (
                                                    <option key={rule} value={rule}>
                                                      {rule === 'partial_mask'
                                                        ? t('dataSources:maskingRulePartialMask')
                                                        : rule === 'hash'
                                                          ? t('dataSources:maskingRuleHash')
                                                          : t('dataSources:maskingRuleRedact')}
                                                    </option>
                                                  ))}
                                                </select>
                                              )}
                                            </>
                                          )}

                                          {!column.nullable && (
                                            <span className="text-[11px] text-muted-foreground">
                                              NOT NULL
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
