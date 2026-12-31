import {
  CONNECTION_LIMITS,
  NAMED_PARAM_NAME_REGEX,
  type ControlledQueryCellValue,
  type QueryParams,
  type QueryParamValue,
} from '@abi/shared';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Database,
  Play,
  Plus,
  RefreshCw,
  Square,
  Table2,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from '@/components/ui';
import { ApiClientError, StaleSessionError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { SqlEditor, type SqlEditorHandle } from './SqlEditor';
import {
  WORKBENCH_SOURCES_QUERY_KEY,
  executeControlledQuery,
  fetchAuthorizedWorkbenchSources,
  fetchDataSourceCatalog,
  workbenchCatalogQueryKey,
} from './sql-workbench-api';
import {
  useSqlWorkbenchStore,
  type WorkbenchParamRow,
  type WorkbenchParamType,
} from './sql-workbench-store';

function buildQueryParamsPayload(
  rows: readonly WorkbenchParamRow[],
  t: (key: string, opts?: Record<string, unknown>) => string,
): { ok: true; params?: QueryParams } | { ok: false; message: string } {
  if (rows.length === 0) {
    return { ok: true };
  }
  const params: Record<string, QueryParamValue> = {};
  for (const row of rows) {
    const name = row.name.trim();
    if (!name) continue;
    if (!NAMED_PARAM_NAME_REGEX.test(name)) {
      return {
        ok: false,
        message: t('sqlWorkbench:paramsInvalidName', { name }),
      };
    }
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      return {
        ok: false,
        message: t('sqlWorkbench:paramsDuplicateName', { name }),
      };
    }
    if (row.type === 'null') {
      params[name] = null;
    } else if (row.type === 'boolean') {
      params[name] = row.value === 'true';
    } else if (row.type === 'number') {
      const parsed = Number(row.value.trim());
      if (row.value.trim().length === 0 || !Number.isFinite(parsed)) {
        return {
          ok: false,
          message: t('sqlWorkbench:paramsInvalidNumber', { name }),
        };
      }
      params[name] = parsed;
    } else {
      params[name] = row.value;
    }
  }
  return Object.keys(params).length > 0 ? { ok: true, params } : { ok: true };
}

function renderCellValue(cell: ControlledQueryCellValue, nullLabel: string) {
  if (cell === null) {
    return (
      <span className="inline-block rounded-sm bg-muted px-1.5 py-0.5 text-[11px] font-medium italic text-muted-foreground">
        {nullLabel}
      </span>
    );
  }
  if (typeof cell === 'boolean') {
    return <span className="font-mono text-xs">{cell ? 'true' : 'false'}</span>;
  }
  // Exact decimal strings are rendered verbatim with tabular monospace numerals.
  return <span className="font-mono text-xs tabular-nums">{String(cell)}</span>;
}

export function SqlWorkbenchPage() {
  const { t } = useTranslation(['sqlWorkbench', 'common']);
  const canUseDataSources = useAuthStore((state) =>
    Boolean(state.capabilities?.nav.dataSources),
  );
  const selectedDataSourceId = useSqlWorkbenchStore((s) => s.selectedDataSourceId);
  const sql = useSqlWorkbenchStore((s) => s.sql);
  const paramsOpen = useSqlWorkbenchStore((s) => s.paramsOpen);
  const params = useSqlWorkbenchStore((s) => s.params);
  const maxRows = useSqlWorkbenchStore((s) => s.maxRows);
  const timeoutSeconds = useSqlWorkbenchStore((s) => s.timeoutSeconds);
  const executionStatus = useSqlWorkbenchStore((s) => s.executionStatus);
  const result = useSqlWorkbenchStore((s) => s.result);
  const error = useSqlWorkbenchStore((s) => s.error);

  const setSelectedDataSourceId = useSqlWorkbenchStore((s) => s.setSelectedDataSourceId);
  const setSql = useSqlWorkbenchStore((s) => s.setSql);
  const setParamsOpen = useSqlWorkbenchStore((s) => s.setParamsOpen);
  const addParam = useSqlWorkbenchStore((s) => s.addParam);
  const updateParam = useSqlWorkbenchStore((s) => s.updateParam);
  const removeParam = useSqlWorkbenchStore((s) => s.removeParam);
  const setMaxRows = useSqlWorkbenchStore((s) => s.setMaxRows);
  const setTimeoutSeconds = useSqlWorkbenchStore((s) => s.setTimeoutSeconds);
  const setRunning = useSqlWorkbenchStore((s) => s.setRunning);
  const setCompleted = useSqlWorkbenchStore((s) => s.setCompleted);
  const setCancelled = useSqlWorkbenchStore((s) => s.setCancelled);
  const setTimeoutError = useSqlWorkbenchStore((s) => s.setTimeoutError);
  const setError = useSqlWorkbenchStore((s) => s.setError);

  const editorRef = useRef<SqlEditorHandle | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const [expandedTables, setExpandedTables] = useState<Set<string>>(() => new Set());

  // Abort any in-flight query when unmounting the workbench page.
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  const sourcesQuery = useQuery({
    queryKey: WORKBENCH_SOURCES_QUERY_KEY,
    queryFn: ({ signal }) => fetchAuthorizedWorkbenchSources(signal),
    enabled: canUseDataSources,
    retry: false,
  });

  const authorizedSources = useMemo(() => sourcesQuery.data ?? [], [sourcesQuery.data]);

  // Auto-select the first authorized active source when none is selected or the selected one vanished.
  useEffect(() => {
    if (!sourcesQuery.isSuccess) return;
    if (authorizedSources.length === 0) {
      if (selectedDataSourceId !== null) {
        setSelectedDataSourceId(null);
      }
      return;
    }
    const stillValid = authorizedSources.some((ds) => ds.id === selectedDataSourceId);
    if (!stillValid) {
      setSelectedDataSourceId(authorizedSources[0]!.id);
    }
  }, [sourcesQuery.isSuccess, authorizedSources, selectedDataSourceId, setSelectedDataSourceId]);

  const selectedSource = useMemo(
    () => authorizedSources.find((ds) => ds.id === selectedDataSourceId) ?? null,
    [authorizedSources, selectedDataSourceId],
  );

  const catalogQuery = useQuery({
    queryKey: workbenchCatalogQueryKey(selectedDataSourceId ?? '__none__'),
    queryFn: ({ signal }) => fetchDataSourceCatalog(selectedDataSourceId!, signal),
    enabled: Boolean(selectedDataSourceId) && canUseDataSources,
    retry: false,
  });

  const catalogTables = useMemo(
    () => catalogQuery.data?.tables ?? [],
    [catalogQuery.data],
  );

  // Auto-expand tables when catalog loads for a newly selected source.
  useEffect(() => {
    if (catalogTables.length > 0) {
      setExpandedTables(new Set(catalogTables.map((tb) => `${tb.schema}.${tb.name}`)));
    } else {
      setExpandedTables(new Set());
    }
  }, [selectedDataSourceId, catalogTables]);

  const isRunning = executionStatus === 'running';

  function toggleTable(tableKey: string) {
    setExpandedTables((prev) => {
      const next = new Set(prev);
      if (next.has(tableKey)) next.delete(tableKey);
      else next.add(tableKey);
      return next;
    });
  }

  function handleCancel() {
    const controller = abortControllerRef.current;
    if (controller) {
      abortControllerRef.current = null;
      controller.abort();
    }
    setCancelled();
  }

  async function handleRun() {
    if (isRunning) return;
    if (!selectedDataSourceId) {
      setError({ message: t('sqlWorkbench:dataSourceRequired') });
      return;
    }
    const trimmedSql = sql.trim();
    if (!trimmedSql) {
      setError({ message: t('sqlWorkbench:sqlRequired') });
      return;
    }

    const parsedParams = buildQueryParamsPayload(params, (key, opts) =>
      opts ? t(key, opts) : t(key),
    );
    if (!parsedParams.ok) {
      setError({ message: parsedParams.message });
      return;
    }

    const boundedMaxRows = Math.min(
      CONNECTION_LIMITS.maxMaxRows,
      Math.max(CONNECTION_LIMITS.minMaxRows, Math.floor(maxRows || CONNECTION_LIMITS.defaultMaxRows)),
    );
    const boundedTimeoutMs = Math.min(
      CONNECTION_LIMITS.maxTimeoutMs,
      Math.max(
        CONNECTION_LIMITS.minTimeoutMs,
        Math.floor((timeoutSeconds || 30) * 1000),
      ),
    );

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setRunning();

    try {
      const response = await executeControlledQuery(
        selectedDataSourceId,
        {
          sql: trimmedSql,
          ...(parsedParams.params ? { params: parsedParams.params } : {}),
          maxRows: boundedMaxRows,
          timeoutMs: boundedTimeoutMs,
        },
        controller.signal,
      );
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (!controller.signal.aborted) {
        setCompleted(response);
      }
    } catch (err) {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (err instanceof StaleSessionError) {
        return;
      }
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        setCancelled();
        return;
      }
      if (err instanceof ApiClientError) {
        if (err.messageKey === 'controlledQuery.cancelled') {
          setCancelled();
          return;
        }
        if (err.messageKey === 'controlledQuery.timeout') {
          setTimeoutError({
            message: err.message,
            messageKey: err.messageKey,
            errorCode: err.errorCode,
          });
          return;
        }
        setError({
          message: err.message,
          messageKey: err.messageKey,
          errorCode: err.errorCode,
          sqlLocation: err.sqlLocation,
        });
        return;
      }
      setError({
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return (
    <div className="flex h-full w-full flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">{t('sqlWorkbench:title')}</h2>
          <p className="text-sm text-muted-foreground">{t('sqlWorkbench:subtitle')}</p>
        </div>
      </div>

      {!canUseDataSources && (
        <Alert variant="destructive">{t('sqlWorkbench:missingDataSourceUseNotice')}</Alert>
      )}

      {/* Top Toolbar */}
      <Card>
        <CardContent className="flex flex-col gap-3 p-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[220px] flex-1 space-y-1">
              <Label htmlFor="workbench-ds-select">{t('sqlWorkbench:dataSourceLabel')}</Label>
              <select
                id="workbench-ds-select"
                aria-label={t('sqlWorkbench:dataSourceLabel')}
                value={selectedDataSourceId ?? ''}
                disabled={!canUseDataSources || isRunning || authorizedSources.length === 0}
                onChange={(e) => setSelectedDataSourceId(e.target.value || null)}
                className="flex h-9 w-full rounded-sm border border-input bg-background px-3 py-1 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              >
                {authorizedSources.length === 0 ? (
                  <option value="">{t('sqlWorkbench:noAuthorizedSources')}</option>
                ) : (
                  authorizedSources.map((ds) => (
                    <option key={ds.id} value={ds.id}>
                      {ds.name} ({ds.dialect})
                    </option>
                  ))
                )}
              </select>
            </div>

            <div className="w-28 space-y-1">
              <Label htmlFor="workbench-max-rows">{t('sqlWorkbench:maxRowsLabel')}</Label>
              <Input
                id="workbench-max-rows"
                type="number"
                min={CONNECTION_LIMITS.minMaxRows}
                max={CONNECTION_LIMITS.maxMaxRows}
                value={maxRows}
                disabled={isRunning}
                onChange={(e) => setMaxRows(Number(e.target.value))}
                className="h-9"
              />
            </div>

            <div className="w-24 space-y-1">
              <Label htmlFor="workbench-timeout">{t('sqlWorkbench:timeoutLabel')}</Label>
              <Input
                id="workbench-timeout"
                type="number"
                min={Math.ceil(CONNECTION_LIMITS.minTimeoutMs / 1000)}
                max={Math.floor(CONNECTION_LIMITS.maxTimeoutMs / 1000)}
                value={timeoutSeconds}
                disabled={isRunning}
                onChange={(e) => setTimeoutSeconds(Number(e.target.value))}
                className="h-9"
              />
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setParamsOpen(!paramsOpen)}
              >
                {paramsOpen ? (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {t('sqlWorkbench:paramsToggle', { count: params.length })}
              </Button>

              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={!canUseDataSources || isRunning}
                onClick={() => {
                  void sourcesQuery.refetch();
                  if (selectedDataSourceId) void catalogQuery.refetch();
                }}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                {t('sqlWorkbench:refreshSources')}
              </Button>

              {isRunning ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={handleCancel}
                >
                  <Square className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('sqlWorkbench:cancelButton')}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  disabled={!canUseDataSources || !selectedDataSourceId}
                  onClick={() => {
                    void handleRun();
                  }}
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('sqlWorkbench:runButton')}
                </Button>
              )}
            </div>
          </div>

          {/* Collapsible Named Parameters Panel */}
          {paramsOpen && (
            <div className="rounded-sm border border-split bg-muted/30 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">
                  {t('sqlWorkbench:paramsEmpty')}
                </span>
                <Button type="button" variant="secondary" size="sm" onClick={addParam}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('sqlWorkbench:paramsAdd')}
                </Button>
              </div>
              {params.map((row) => (
                <div key={row.id} className="flex flex-wrap items-center gap-2">
                  <Input
                    aria-label={t('sqlWorkbench:paramsNamePlaceholder')}
                    placeholder={t('sqlWorkbench:paramsNamePlaceholder')}
                    value={row.name}
                    onChange={(e) => updateParam(row.id, { name: e.target.value })}
                    className="h-8 w-44 font-mono text-xs"
                  />
                  <select
                    aria-label="Parameter type"
                    value={row.type}
                    onChange={(e) =>
                      updateParam(row.id, {
                        type: e.target.value as WorkbenchParamType,
                        value: e.target.value === 'boolean' ? 'true' : row.value,
                      })
                    }
                    className="h-8 rounded-sm border border-input bg-background px-2 text-xs"
                  >
                    <option value="string">{t('sqlWorkbench:paramsTypeString')}</option>
                    <option value="number">{t('sqlWorkbench:paramsTypeNumber')}</option>
                    <option value="boolean">{t('sqlWorkbench:paramsTypeBoolean')}</option>
                    <option value="null">{t('sqlWorkbench:paramsTypeNull')}</option>
                  </select>
                  {row.type === 'boolean' ? (
                    <select
                      aria-label={t('sqlWorkbench:paramsValuePlaceholder')}
                      value={row.value}
                      onChange={(e) => updateParam(row.id, { value: e.target.value })}
                      className="h-8 flex-1 rounded-sm border border-input bg-background px-2 text-xs"
                    >
                      <option value="true">true</option>
                      <option value="false">false</option>
                    </select>
                  ) : row.type === 'null' ? (
                    <div className="flex h-8 flex-1 items-center rounded-sm border border-dashed border-input px-2 text-xs italic text-muted-foreground">
                      NULL
                    </div>
                  ) : (
                    <Input
                      aria-label={t('sqlWorkbench:paramsValuePlaceholder')}
                      placeholder={t('sqlWorkbench:paramsValuePlaceholder')}
                      value={row.value}
                      onChange={(e) => updateParam(row.id, { value: e.target.value })}
                      className="h-8 flex-1 font-mono text-xs"
                    />
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={t('sqlWorkbench:paramsRemove')}
                    onClick={() => removeParam(row.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Main Split Layout: Approved Scope Tree (Left) + Editor & Results (Right) */}
      <div className="grid flex-1 gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        {/* Approved Scope Schema Tree */}
        <Card className="flex min-h-[360px] flex-col">
          <CardHeader className="border-b border-split px-3 py-2.5">
            <div className="flex items-center gap-1.5">
              <Database className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <CardTitle className="text-sm">{t('sqlWorkbench:catalogTitle')}</CardTitle>
            </div>
          </CardHeader>
          <CardContent className="flex-1 overflow-y-auto p-2 text-xs">
            {!selectedDataSourceId ? (
              <p className="p-2 text-muted-foreground">{t('sqlWorkbench:catalogSelectSource')}</p>
            ) : catalogQuery.isPending ? (
              <p className="p-2 text-muted-foreground">{t('sqlWorkbench:catalogLoading')}</p>
            ) : catalogQuery.isError ? (
              <Alert variant="destructive" className="text-xs">
                {t('sqlWorkbench:catalogLoadFailed', {
                  message:
                    catalogQuery.error instanceof Error
                      ? catalogQuery.error.message
                      : String(catalogQuery.error),
                })}
              </Alert>
            ) : catalogTables.length === 0 ? (
              <p className="p-2 text-muted-foreground">{t('sqlWorkbench:catalogEmpty')}</p>
            ) : (
              <ul className="space-y-1">
                {catalogTables.map((table) => {
                  const key = `${table.schema}.${table.name}`;
                  const isOpen = expandedTables.has(key);
                  return (
                    <li key={key}>
                      <div className="flex items-center gap-1 rounded-sm px-1.5 py-1 hover:bg-accent">
                        <button
                          type="button"
                          onClick={() => toggleTable(key)}
                          className="flex shrink-0 items-center text-muted-foreground"
                          aria-label={key}
                        >
                          {isOpen ? (
                            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </button>
                        <Table2 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                        <button
                          type="button"
                          onClick={() => editorRef.current?.insertText(key)}
                          className="truncate text-left font-medium hover:underline"
                          title={key}
                        >
                          {key}
                        </button>
                      </div>
                      {isOpen && (
                        <ul className="ml-6 space-y-0.5 border-l border-split pl-2">
                          {table.columns.map((col) => (
                            <li key={col.name}>
                              <button
                                type="button"
                                onClick={() => editorRef.current?.insertText(col.name)}
                                className="flex w-full items-center justify-between gap-2 rounded-sm px-1.5 py-0.5 text-left hover:bg-accent"
                              >
                                <span className="truncate font-mono">{col.name}</span>
                                <span className="shrink-0 text-[10px] text-muted-foreground">
                                  {col.logicalType}
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>

        {/* Editor & Results Stack */}
        <div className="flex min-w-0 flex-col gap-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between border-b border-split px-3 py-2">
              <CardTitle className="text-sm">{t('sqlWorkbench:editorLabel')}</CardTitle>
              <span className="text-[11px] text-muted-foreground">
                {t('sqlWorkbench:shortcutHint')}
              </span>
            </CardHeader>
            <CardContent className="p-3 space-y-2">
              <SqlEditor
                ref={editorRef}
                value={sql}
                onChange={setSql}
                onRun={() => {
                  void handleRun();
                }}
                dialect={selectedSource?.dialect}
                catalogTables={catalogTables}
                placeholder={t('sqlWorkbench:editorPlaceholder')}
                ariaLabel={t('sqlWorkbench:editorLabel')}
                errorLocation={error?.sqlLocation}
                errorMessage={error?.message}
                disabled={isRunning}
              />

              {executionStatus === 'cancelled' && (
                <Alert>{t('sqlWorkbench:statusCancelled')}</Alert>
              )}

              {executionStatus === 'timeout' && (
                <Alert variant="destructive">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <div>
                      <p>{t('sqlWorkbench:statusTimeout')}</p>
                      {error?.message && (
                        <p className="mt-1 font-mono text-xs opacity-90">{error.message}</p>
                      )}
                    </div>
                  </div>
                </Alert>
              )}

              {executionStatus === 'error' && error && (
                <Alert variant="destructive">
                  <div className="flex flex-col gap-1">
                    <p>{error.message}</p>
                    {error.sqlLocation?.line && (
                      <p className="font-mono text-xs opacity-90">
                        {t('sqlWorkbench:errorLocation', {
                          line: error.sqlLocation.line,
                          column: error.sqlLocation.column ?? 1,
                        })}
                      </p>
                    )}
                  </div>
                </Alert>
              )}
            </CardContent>
          </Card>

          <Card className="flex min-h-[240px] flex-1 flex-col">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-split px-3 py-2">
              <CardTitle className="text-sm">{t('sqlWorkbench:resultsTitle')}</CardTitle>
              {result && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>
                    {t('sqlWorkbench:resultsMeta', {
                      rows: result.rowCount,
                      durationMs: result.durationMs,
                    })}
                  </span>
                  {result.truncated && (
                    <Badge variant="warning">
                      {t('sqlWorkbench:resultsTruncatedBanner', { rows: result.rowCount })}
                    </Badge>
                  )}
                </div>
              )}
            </CardHeader>
            <CardContent className="flex-1 overflow-auto p-3">
              {!result ? (
                <p className="text-sm text-muted-foreground">{t('sqlWorkbench:resultsIdle')}</p>
              ) : (
                <div className="space-y-2">
                  {result.truncated && (
                    <Alert>
                      <div className="flex items-center gap-2 text-xs">
                        <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>
                          {t('sqlWorkbench:resultsTruncatedBanner', { rows: result.rowCount })}
                        </span>
                      </div>
                    </Alert>
                  )}
                  {result.rows.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t('sqlWorkbench:resultsEmpty')}</p>
                  ) : (
                    <div className="overflow-x-auto rounded-sm border border-border">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead className="bg-muted/60">
                          <tr>
                            {result.columns.map((col, idx) => (
                              <th
                                key={`${col.name}-${idx}`}
                                className="whitespace-nowrap border-b border-r border-split px-3 py-2 font-medium last:border-r-0"
                              >
                                <div className="flex items-center gap-1.5">
                                  <span>{col.name}</span>
                                  <span className="text-[10px] font-normal text-muted-foreground">
                                    {col.logicalType}
                                  </span>
                                </div>
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-split">
                          {result.rows.map((row, rIdx) => (
                            <tr key={rIdx} className="hover:bg-muted/30">
                              {row.map((cell, cIdx) => (
                                <td
                                  key={cIdx}
                                  className="whitespace-nowrap border-r border-split px-3 py-1.5 last:border-r-0"
                                >
                                  {renderCellValue(cell, t('sqlWorkbench:nullValue'))}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
