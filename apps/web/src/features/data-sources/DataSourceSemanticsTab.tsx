import {
  SEMANTIC_COLUMN_ROLES,
  SEMANTIC_RELATION_CARDINALITIES,
  SEMANTIC_RELATION_JOIN_TYPES,
  type ConfirmSemanticEntryTarget,
  type DataSourceSummary,
  type SemanticColumnRole,
  type SemanticDriftStatus,
  type SemanticEntryStatus,
  type SemanticEntryType,
  type SemanticRelationCardinality,
  type SemanticRelationJoinType,
  type SemanticSourceOrigin,
  type SemanticTermKind,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Badge, Button, Input, Label } from '@/components/ui';
import { ApiClientError } from '@/lib/http';
import {
  confirmSemanticEntries,
  createSemanticRelation,
  createSemanticTerm,
  dataSourceSemanticsQueryKey,
  deleteSemanticColumn,
  deleteSemanticRelation,
  deleteSemanticTable,
  deleteSemanticTerm,
  fetchManageSemantics,
  updateSemanticRelation,
  updateSemanticTerm,
  upsertSemanticColumn,
  upsertSemanticTable,
} from './semantics-api';
import { SemanticAiSuggestPanel } from './SemanticAiSuggestPanel';
import { SemanticDraftReviewSection, type DraftSaveHandlers } from './SemanticDraftReviewSection';

const SELECT_CLASS_NAME =
  'flex h-9 w-full rounded-sm border border-input bg-card px-3 py-1 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

const TEXTAREA_CLASS_NAME =
  'flex min-h-[72px] w-full rounded-sm border border-input bg-card px-3 py-2 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

type SectionId = 'objects' | 'relations' | 'terms' | 'drafts';

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function splitCsv(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseColumnRefs(raw: string) {
  return raw
    .split(/[\n,，]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const parts = item.split('.');
      if (parts.length !== 4) {
        return null;
      }
      return {
        database: parts[0]!.trim(),
        schema: parts[1]!.trim(),
        table: parts[2]!.trim(),
        column: parts[3]!.trim(),
      };
    })
    .filter((item): item is { database: string; schema: string; table: string; column: string } => item !== null);
}

export function DataSourceSemanticsTab({ dataSource }: { dataSource: DataSourceSummary }) {
  const { t } = useTranslation(['dataSources', 'common']);
  const queryClient = useQueryClient();
  const queryKey = dataSourceSemanticsQueryKey(dataSource.id);

  const [section, setSection] = useState<SectionId>('objects');
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);

  const [showTableForm, setShowTableForm] = useState(false);
  const [tableForm, setTableForm] = useState({
    database: dataSource.connectionConfig.database,
    schema: dataSource.connectionConfig.defaultSchema ?? 'public',
    table: '',
    displayName: '',
    description: '',
    aliases: '',
  });

  const [showColumnForm, setShowColumnForm] = useState(false);
  const [columnForm, setColumnForm] = useState({
    database: dataSource.connectionConfig.database,
    schema: dataSource.connectionConfig.defaultSchema ?? 'public',
    table: '',
    column: '',
    displayName: '',
    description: '',
    aliases: '',
    semanticRole: '' as '' | SemanticColumnRole,
    unit: '',
  });

  const [showRelationForm, setShowRelationForm] = useState(false);
  const [relationForm, setRelationForm] = useState({
    sourceTable: '',
    sourceColumn: '',
    targetTable: '',
    targetColumn: '',
    joinType: 'inner' as SemanticRelationJoinType,
    cardinality: 'many_to_one' as SemanticRelationCardinality,
    description: '',
  });

  const [showTermForm, setShowTermForm] = useState(false);
  const [termForm, setTermForm] = useState({
    kind: 'term' as SemanticTermKind,
    code: '',
    name: '',
    aliases: '',
    definition: '',
    filterSql: '',
    aggregationSql: '',
    referencedColumns: '',
    unit: '',
    currencyNote: '',
  });

  const semanticsQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchManageSemantics(dataSource.id, signal),
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey });

  const confirmMutation = useMutation({
    mutationFn: (target: ConfirmSemanticEntryTarget) =>
      confirmSemanticEntries(dataSource.id, { entries: [target] }),
    onSuccess: () => {
      setFeedbackError(null);
      setFeedbackSuccess(t('dataSources:semanticsConfirmSuccess'));
      void invalidate();
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  const batchConfirmMutation = useMutation({
    mutationFn: (entries: ConfirmSemanticEntryTarget[]) =>
      confirmSemanticEntries(dataSource.id, { entries }),
    onSuccess: (res) => {
      setFeedbackError(null);
      setFeedbackSuccess(
        res.confirmedCount === 1
          ? t('dataSources:semanticsConfirmSuccess')
          : t('dataSources:semanticsBatchConfirmSuccess', { count: res.confirmedCount }),
      );
      void invalidate();
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  const draftSaveHandlers: DraftSaveHandlers = {
    saveTable: async (entry, patch) => {
      try {
        await upsertSemanticTable(dataSource.id, {
          database: entry.database,
          schema: entry.schema,
          table: entry.table,
          displayName: patch.displayName,
          description: patch.description,
          aliases: patch.aliases,
          status: 'draft',
        });
        setFeedbackError(null);
        setFeedbackSuccess(t('dataSources:semanticsSavedSuccess'));
        await invalidate();
      } catch (err) {
        setFeedbackSuccess(null);
        setFeedbackError(extractErrorMessage(err));
      }
    },
    saveColumn: async (entry, patch) => {
      try {
        await upsertSemanticColumn(dataSource.id, {
          database: entry.database,
          schema: entry.schema,
          table: entry.table,
          column: entry.column,
          displayName: patch.displayName,
          description: patch.description,
          aliases: patch.aliases,
          semanticRole: patch.semanticRole,
          unit: patch.unit,
          enumValues: entry.enumValues,
          status: 'draft',
        });
        setFeedbackError(null);
        setFeedbackSuccess(t('dataSources:semanticsSavedSuccess'));
        await invalidate();
      } catch (err) {
        setFeedbackSuccess(null);
        setFeedbackError(extractErrorMessage(err));
      }
    },
    saveRelation: async (entry, patch) => {
      try {
        await updateSemanticRelation(dataSource.id, entry.id, {
          joinType: patch.joinType,
          cardinality: patch.cardinality,
          description: patch.description,
          status: 'draft',
        });
        setFeedbackError(null);
        setFeedbackSuccess(t('dataSources:semanticsSavedSuccess'));
        await invalidate();
      } catch (err) {
        setFeedbackSuccess(null);
        setFeedbackError(extractErrorMessage(err));
      }
    },
    saveTerm: async (entry, patch) => {
      try {
        await updateSemanticTerm(dataSource.id, entry.id, {
          name: patch.name,
          aliases: patch.aliases,
          definition: patch.definition,
          filterSql: patch.filterSql,
          aggregationSql: patch.aggregationSql,
          unit: patch.unit,
          currencyNote: patch.currencyNote,
          status: 'draft',
        });
        setFeedbackError(null);
        setFeedbackSuccess(t('dataSources:semanticsSavedSuccess'));
        await invalidate();
      } catch (err) {
        setFeedbackSuccess(null);
        setFeedbackError(extractErrorMessage(err));
      }
    },
  };

  const upsertTableMutation = useMutation({
    mutationFn: () =>
      upsertSemanticTable(dataSource.id, {
        database: tableForm.database.trim(),
        schema: tableForm.schema.trim(),
        table: tableForm.table.trim(),
        displayName: tableForm.displayName.trim(),
        description: tableForm.description.trim(),
        aliases: splitCsv(tableForm.aliases),
      }),
    onSuccess: () => {
      setShowTableForm(false);
      setTableForm((prev) => ({ ...prev, table: '', displayName: '', description: '', aliases: '' }));
      setFeedbackError(null);
      setFeedbackSuccess(t('dataSources:semanticsSavedSuccess'));
      void invalidate();
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  const upsertColumnMutation = useMutation({
    mutationFn: () =>
      upsertSemanticColumn(dataSource.id, {
        database: columnForm.database.trim(),
        schema: columnForm.schema.trim(),
        table: columnForm.table.trim(),
        column: columnForm.column.trim(),
        displayName: columnForm.displayName.trim(),
        description: columnForm.description.trim(),
        aliases: splitCsv(columnForm.aliases),
        semanticRole: columnForm.semanticRole === '' ? null : columnForm.semanticRole,
        unit: columnForm.unit.trim() || null,
        enumValues: [],
      }),
    onSuccess: () => {
      setShowColumnForm(false);
      setColumnForm((prev) => ({
        ...prev,
        table: '',
        column: '',
        displayName: '',
        description: '',
        aliases: '',
        semanticRole: '',
        unit: '',
      }));
      setFeedbackError(null);
      setFeedbackSuccess(t('dataSources:semanticsSavedSuccess'));
      void invalidate();
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  const createRelationMutation = useMutation({
    mutationFn: () => {
      const db = dataSource.connectionConfig.database;
      const schema = dataSource.connectionConfig.defaultSchema ?? 'public';
      return createSemanticRelation(dataSource.id, {
        source: {
          database: db,
          schema,
          table: relationForm.sourceTable.trim(),
          column: relationForm.sourceColumn.trim(),
        },
        target: {
          database: db,
          schema,
          table: relationForm.targetTable.trim(),
          column: relationForm.targetColumn.trim(),
        },
        joinType: relationForm.joinType,
        cardinality: relationForm.cardinality,
        description: relationForm.description.trim(),
      });
    },
    onSuccess: () => {
      setShowRelationForm(false);
      setRelationForm({
        sourceTable: '',
        sourceColumn: '',
        targetTable: '',
        targetColumn: '',
        joinType: 'inner',
        cardinality: 'many_to_one',
        description: '',
      });
      setFeedbackError(null);
      setFeedbackSuccess(t('dataSources:semanticsSavedSuccess'));
      void invalidate();
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  const createTermMutation = useMutation({
    mutationFn: () =>
      createSemanticTerm(dataSource.id, {
        kind: termForm.kind,
        code: termForm.code.trim(),
        name: termForm.name.trim(),
        aliases: splitCsv(termForm.aliases),
        definition: termForm.definition.trim(),
        filterSql: termForm.filterSql.trim() || null,
        aggregationSql: termForm.aggregationSql.trim() || null,
        referencedColumns: parseColumnRefs(termForm.referencedColumns),
        unit: termForm.unit.trim() || null,
        currencyNote: termForm.currencyNote.trim() || null,
      }),
    onSuccess: () => {
      setShowTermForm(false);
      setTermForm({
        kind: 'term',
        code: '',
        name: '',
        aliases: '',
        definition: '',
        filterSql: '',
        aggregationSql: '',
        referencedColumns: '',
        unit: '',
        currencyNote: '',
      });
      setFeedbackError(null);
      setFeedbackSuccess(t('dataSources:semanticsSavedSuccess'));
      void invalidate();
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: ({ entryType, id }: { entryType: SemanticEntryType; id: string }) => {
      if (entryType === 'table') return deleteSemanticTable(dataSource.id, id);
      if (entryType === 'column') return deleteSemanticColumn(dataSource.id, id);
      if (entryType === 'relation') return deleteSemanticRelation(dataSource.id, id);
      return deleteSemanticTerm(dataSource.id, id);
    },
    onSuccess: () => {
      setFeedbackError(null);
      setFeedbackSuccess(t('dataSources:semanticsDeletedSuccess'));
      void invalidate();
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  function renderStatusBadge(status: SemanticEntryStatus) {
    return status === 'confirmed' ? (
      <Badge variant="success">{t('dataSources:semanticsStatusConfirmed')}</Badge>
    ) : (
      <Badge variant="warning">{t('dataSources:semanticsStatusDraft')}</Badge>
    );
  }

  function renderOriginBadge(origin: SemanticSourceOrigin) {
    if (origin === 'ai_suggested') {
      return <Badge variant="outline">{t('dataSources:semanticsOriginAi')}</Badge>;
    }
    if (origin === 'demo_seed') {
      return <Badge variant="outline">{t('dataSources:semanticsOriginDemo')}</Badge>;
    }
    return <Badge variant="secondary">{t('dataSources:semanticsOriginManual')}</Badge>;
  }

  function renderDriftBadge(driftStatus: SemanticDriftStatus) {
    if (driftStatus === 'drifted_ref') {
      return <Badge variant="destructive">{t('dataSources:semanticsDriftDrifted')}</Badge>;
    }
    if (driftStatus === 'unapproved_ref') {
      return <Badge variant="destructive">{t('dataSources:semanticsDriftUnapproved')}</Badge>;
    }
    return null;
  }

  const data = semanticsQuery.data;
  const warnings = data?.warnings ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-sm font-medium text-foreground">{t('dataSources:semanticsTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('dataSources:semanticsDescription')}</p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => void invalidate()}
          disabled={semanticsQuery.isFetching}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t('dataSources:refresh')}
        </Button>
      </div>

      {feedbackError && <Alert variant="destructive">{feedbackError}</Alert>}
      {feedbackSuccess && (
        <Alert className="border-success/40 bg-success/10 text-success">{feedbackSuccess}</Alert>
      )}

      <SemanticAiSuggestPanel
        dataSourceId={dataSource.id}
        onGenerated={(result) => {
          void invalidate();
          if (result.createdCount > 0 || result.updatedDraftCount > 0) {
            setSection('drafts');
          }
        }}
      />

      {semanticsQuery.isLoading ? (
        <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
      ) : semanticsQuery.isError ? (
        <Alert variant="destructive">{extractErrorMessage(semanticsQuery.error)}</Alert>
      ) : data ? (
        <>
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge variant="outline">
              {t('dataSources:semanticsSummaryTables', { count: data.summary.tableCount })}
            </Badge>
            <Badge variant="outline">
              {t('dataSources:semanticsSummaryColumns', { count: data.summary.columnCount })}
            </Badge>
            <Badge variant="outline">
              {t('dataSources:semanticsSummaryRelations', { count: data.summary.relationCount })}
            </Badge>
            <Badge variant="outline">
              {t('dataSources:semanticsSummaryTerms', {
                count: data.summary.termCount + data.summary.metricCount,
              })}
            </Badge>
            {data.summary.draftCount > 0 && (
              <Badge variant="warning">
                {t('dataSources:semanticsSummaryDrafts', { count: data.summary.draftCount })}
              </Badge>
            )}
          </div>

          {warnings.length > 0 && (
            <Alert variant="destructive" className="space-y-2">
              <div className="flex items-center gap-2 text-xs font-medium">
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{t('dataSources:semanticsDriftBannerTitle', { count: warnings.length })}</span>
              </div>
              <p className="text-xs">{t('dataSources:semanticsDriftBannerDescription')}</p>
              <ul className="space-y-1 text-xs font-mono">
                {warnings.map((w) => (
                  <li key={`${w.entryType}:${w.entryId}`}>
                    [{w.driftStatus === 'drifted_ref'
                      ? t('dataSources:semanticsDriftDrifted')
                      : t('dataSources:semanticsDriftUnapproved')}] {w.label} ({w.key})
                  </li>
                ))}
              </ul>
            </Alert>
          )}

          <div className="flex flex-wrap items-center gap-2 border-b border-border pb-2">
            <Button
              type="button"
              size="sm"
              variant={section === 'objects' ? 'default' : 'secondary'}
              onClick={() => setSection('objects')}
            >
              {t('dataSources:semanticsTabObjects', {
                count: data.tables.length + data.columns.length,
              })}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={section === 'relations' ? 'default' : 'secondary'}
              onClick={() => setSection('relations')}
            >
              {t('dataSources:semanticsTabRelations', { count: data.relations.length })}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={section === 'terms' ? 'default' : 'secondary'}
              onClick={() => setSection('terms')}
            >
              {t('dataSources:semanticsTabTerms', { count: data.terms.length })}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={section === 'drafts' ? 'default' : 'secondary'}
              onClick={() => setSection('drafts')}
            >
              {t('dataSources:semanticsTabDrafts', { count: data.summary.draftCount })}
            </Button>
          </div>

          {section === 'drafts' && (
            <SemanticDraftReviewSection
              data={data}
              isBusy={batchConfirmMutation.isPending || deleteMutation.isPending}
              onConfirmBatch={(entries) => batchConfirmMutation.mutate(entries)}
              onDelete={(entryType, id) => deleteMutation.mutate({ entryType, id })}
              onSaveDraft={draftSaveHandlers}
            />
          )}

          {section === 'objects' && (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="secondary" onClick={() => setShowTableForm((v) => !v)}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('dataSources:semanticsAddTable')}
                </Button>
                <Button type="button" size="sm" variant="secondary" onClick={() => setShowColumnForm((v) => !v)}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('dataSources:semanticsAddColumn')}
                </Button>
              </div>

              {showTableForm && (
                <form
                  className="grid gap-3 rounded-sm border border-border p-3 sm:grid-cols-2"
                  onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    upsertTableMutation.mutate();
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor="sem-table-name">{t('dataSources:semanticsFieldTable')}</Label>
                    <Input
                      id="sem-table-name"
                      required
                      value={tableForm.table}
                      onChange={(e) => setTableForm((p) => ({ ...p, table: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-table-display">{t('dataSources:semanticsFieldDisplayName')}</Label>
                    <Input
                      id="sem-table-display"
                      required
                      value={tableForm.displayName}
                      onChange={(e) => setTableForm((p) => ({ ...p, displayName: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="sem-table-desc">{t('dataSources:semanticsFieldDescription')}</Label>
                    <Input
                      id="sem-table-desc"
                      value={tableForm.description}
                      onChange={(e) => setTableForm((p) => ({ ...p, description: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="sem-table-aliases">{t('dataSources:semanticsFieldAliases')}</Label>
                    <Input
                      id="sem-table-aliases"
                      value={tableForm.aliases}
                      onChange={(e) => setTableForm((p) => ({ ...p, aliases: e.target.value }))}
                    />
                  </div>
                  <div className="flex justify-end gap-2 sm:col-span-2">
                    <Button type="button" variant="secondary" size="sm" onClick={() => setShowTableForm(false)}>
                      {t('common:cancel')}
                    </Button>
                    <Button type="submit" size="sm" disabled={upsertTableMutation.isPending}>
                      {t('dataSources:semanticsSaveTable')}
                    </Button>
                  </div>
                </form>
              )}

              {showColumnForm && (
                <form
                  className="grid gap-3 rounded-sm border border-border p-3 sm:grid-cols-2"
                  onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    upsertColumnMutation.mutate();
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor="sem-col-table">{t('dataSources:semanticsFieldTable')}</Label>
                    <Input
                      id="sem-col-table"
                      required
                      value={columnForm.table}
                      onChange={(e) => setColumnForm((p) => ({ ...p, table: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-col-name">{t('dataSources:semanticsFieldColumn')}</Label>
                    <Input
                      id="sem-col-name"
                      required
                      value={columnForm.column}
                      onChange={(e) => setColumnForm((p) => ({ ...p, column: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-col-display">{t('dataSources:semanticsFieldDisplayName')}</Label>
                    <Input
                      id="sem-col-display"
                      required
                      value={columnForm.displayName}
                      onChange={(e) => setColumnForm((p) => ({ ...p, displayName: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-col-role">{t('dataSources:semanticsFieldRole')}</Label>
                    <select
                      id="sem-col-role"
                      className={SELECT_CLASS_NAME}
                      value={columnForm.semanticRole}
                      onChange={(e) =>
                        setColumnForm((p) => ({ ...p, semanticRole: e.target.value as '' | SemanticColumnRole }))
                      }
                    >
                      <option value="">-</option>
                      {SEMANTIC_COLUMN_ROLES.map((role) => (
                        <option key={role} value={role}>
                          {role}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="sem-col-desc">{t('dataSources:semanticsFieldDescription')}</Label>
                    <Input
                      id="sem-col-desc"
                      value={columnForm.description}
                      onChange={(e) => setColumnForm((p) => ({ ...p, description: e.target.value }))}
                    />
                  </div>
                  <div className="flex justify-end gap-2 sm:col-span-2">
                    <Button type="button" variant="secondary" size="sm" onClick={() => setShowColumnForm(false)}>
                      {t('common:cancel')}
                    </Button>
                    <Button type="submit" size="sm" disabled={upsertColumnMutation.isPending}>
                      {t('dataSources:semanticsSaveColumn')}
                    </Button>
                  </div>
                </form>
              )}

              <div className="space-y-2">
                {data.tables.map((tbl) => (
                  <div key={tbl.id} className="flex items-start justify-between gap-3 rounded-sm border border-border p-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium">{tbl.displayName}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {tbl.database}.{tbl.schema}.{tbl.table}
                        </span>
                        {renderStatusBadge(tbl.status)}
                        {renderOriginBadge(tbl.sourceOrigin)}
                        {renderDriftBadge(tbl.driftStatus)}
                      </div>
                      {tbl.description && <p className="text-xs text-muted-foreground">{tbl.description}</p>}
                    </div>
                    <div className="flex shrink-0 gap-1">
                      {tbl.status === 'draft' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => confirmMutation.mutate({ entryType: 'table', id: tbl.id })}
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          {t('dataSources:semanticsConfirmButton')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={t('common:delete')}
                        onClick={() => deleteMutation.mutate({ entryType: 'table', id: tbl.id })}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                ))}

                {data.columns.map((col) => (
                  <div key={col.id} className="flex items-start justify-between gap-3 rounded-sm border border-border p-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium">{col.displayName}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {col.table}.{col.column}
                        </span>
                        {col.semanticRole && <Badge variant="outline">{col.semanticRole}</Badge>}
                        {renderStatusBadge(col.status)}
                        {renderOriginBadge(col.sourceOrigin)}
                        {renderDriftBadge(col.driftStatus)}
                      </div>
                      {col.description && <p className="text-xs text-muted-foreground">{col.description}</p>}
                    </div>
                    <div className="flex shrink-0 gap-1">
                      {col.status === 'draft' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => confirmMutation.mutate({ entryType: 'column', id: col.id })}
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          {t('dataSources:semanticsConfirmButton')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={t('common:delete')}
                        onClick={() => deleteMutation.mutate({ entryType: 'column', id: col.id })}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                ))}

                {data.tables.length === 0 && data.columns.length === 0 && (
                  <p className="text-xs text-muted-foreground">{t('dataSources:semanticsEmptyObjects')}</p>
                )}
              </div>
            </div>
          )}

          {section === 'relations' && (
            <div className="space-y-4">
              <Button type="button" size="sm" variant="secondary" onClick={() => setShowRelationForm((v) => !v)}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {t('dataSources:semanticsAddRelation')}
              </Button>

              {showRelationForm && (
                <form
                  className="grid gap-3 rounded-sm border border-border p-3 sm:grid-cols-2"
                  onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    createRelationMutation.mutate();
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor="sem-rel-src-table">{t('dataSources:semanticsFieldSourceTable')}</Label>
                    <Input
                      id="sem-rel-src-table"
                      required
                      value={relationForm.sourceTable}
                      onChange={(e) => setRelationForm((p) => ({ ...p, sourceTable: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-rel-src-col">{t('dataSources:semanticsFieldSourceColumn')}</Label>
                    <Input
                      id="sem-rel-src-col"
                      required
                      value={relationForm.sourceColumn}
                      onChange={(e) => setRelationForm((p) => ({ ...p, sourceColumn: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-rel-tgt-table">{t('dataSources:semanticsFieldTargetTable')}</Label>
                    <Input
                      id="sem-rel-tgt-table"
                      required
                      value={relationForm.targetTable}
                      onChange={(e) => setRelationForm((p) => ({ ...p, targetTable: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-rel-tgt-col">{t('dataSources:semanticsFieldTargetColumn')}</Label>
                    <Input
                      id="sem-rel-tgt-col"
                      required
                      value={relationForm.targetColumn}
                      onChange={(e) => setRelationForm((p) => ({ ...p, targetColumn: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-rel-join">{t('dataSources:semanticsFieldJoinType')}</Label>
                    <select
                      id="sem-rel-join"
                      className={SELECT_CLASS_NAME}
                      value={relationForm.joinType}
                      onChange={(e) =>
                        setRelationForm((p) => ({ ...p, joinType: e.target.value as SemanticRelationJoinType }))
                      }
                    >
                      {SEMANTIC_RELATION_JOIN_TYPES.map((jt) => (
                        <option key={jt} value={jt}>
                          {jt}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-rel-card">{t('dataSources:semanticsFieldCardinality')}</Label>
                    <select
                      id="sem-rel-card"
                      className={SELECT_CLASS_NAME}
                      value={relationForm.cardinality}
                      onChange={(e) =>
                        setRelationForm((p) => ({ ...p, cardinality: e.target.value as SemanticRelationCardinality }))
                      }
                    >
                      {SEMANTIC_RELATION_CARDINALITIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="sem-rel-desc">{t('dataSources:semanticsFieldDescription')}</Label>
                    <Input
                      id="sem-rel-desc"
                      value={relationForm.description}
                      onChange={(e) => setRelationForm((p) => ({ ...p, description: e.target.value }))}
                    />
                  </div>
                  <div className="flex justify-end gap-2 sm:col-span-2">
                    <Button type="button" variant="secondary" size="sm" onClick={() => setShowRelationForm(false)}>
                      {t('common:cancel')}
                    </Button>
                    <Button type="submit" size="sm" disabled={createRelationMutation.isPending}>
                      {t('dataSources:semanticsSaveRelation')}
                    </Button>
                  </div>
                </form>
              )}

              <div className="space-y-2">
                {data.relations.map((rel) => (
                  <div key={rel.id} className="flex items-start justify-between gap-3 rounded-sm border border-border p-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-medium">
                          {rel.source.table}.{rel.source.column} → {rel.target.table}.{rel.target.column}
                        </span>
                        <Badge variant="outline">{rel.joinType}</Badge>
                        <Badge variant="outline">{rel.cardinality}</Badge>
                        {renderStatusBadge(rel.status)}
                        {renderOriginBadge(rel.sourceOrigin)}
                        {renderDriftBadge(rel.driftStatus)}
                      </div>
                      {rel.description && <p className="text-xs text-muted-foreground">{rel.description}</p>}
                    </div>
                    <div className="flex shrink-0 gap-1">
                      {rel.status === 'draft' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => confirmMutation.mutate({ entryType: 'relation', id: rel.id })}
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          {t('dataSources:semanticsConfirmButton')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={t('common:delete')}
                        onClick={() => deleteMutation.mutate({ entryType: 'relation', id: rel.id })}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                ))}
                {data.relations.length === 0 && (
                  <p className="text-xs text-muted-foreground">{t('dataSources:semanticsEmptyRelations')}</p>
                )}
              </div>
            </div>
          )}

          {section === 'terms' && (
            <div className="space-y-4">
              <Button type="button" size="sm" variant="secondary" onClick={() => setShowTermForm((v) => !v)}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {t('dataSources:semanticsAddTerm')}
              </Button>

              {showTermForm && (
                <form
                  className="grid gap-3 rounded-sm border border-border p-3 sm:grid-cols-2"
                  onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    createTermMutation.mutate();
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor="sem-term-kind">{t('dataSources:semanticsFieldKind')}</Label>
                    <select
                      id="sem-term-kind"
                      className={SELECT_CLASS_NAME}
                      value={termForm.kind}
                      onChange={(e) =>
                        setTermForm((p) => ({ ...p, kind: e.target.value as SemanticTermKind }))
                      }
                    >
                      <option value="term">{t('dataSources:semanticsKindTerm')}</option>
                      <option value="metric">{t('dataSources:semanticsKindMetric')}</option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-term-code">{t('dataSources:semanticsFieldCode')}</Label>
                    <Input
                      id="sem-term-code"
                      required
                      value={termForm.code}
                      onChange={(e) => setTermForm((p) => ({ ...p, code: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-term-name">{t('dataSources:semanticsFieldName')}</Label>
                    <Input
                      id="sem-term-name"
                      required
                      value={termForm.name}
                      onChange={(e) => setTermForm((p) => ({ ...p, name: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-term-unit">{t('dataSources:semanticsFieldUnit')}</Label>
                    <Input
                      id="sem-term-unit"
                      value={termForm.unit}
                      onChange={(e) => setTermForm((p) => ({ ...p, unit: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="sem-term-def">{t('dataSources:semanticsFieldDefinition')}</Label>
                    <textarea
                      id="sem-term-def"
                      required
                      className={TEXTAREA_CLASS_NAME}
                      value={termForm.definition}
                      onChange={(e) => setTermForm((p) => ({ ...p, definition: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-term-filter">{t('dataSources:semanticsFieldFilterSql')}</Label>
                    <Input
                      id="sem-term-filter"
                      value={termForm.filterSql}
                      onChange={(e) => setTermForm((p) => ({ ...p, filterSql: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="sem-term-agg">{t('dataSources:semanticsFieldAggregationSql')}</Label>
                    <Input
                      id="sem-term-agg"
                      value={termForm.aggregationSql}
                      onChange={(e) => setTermForm((p) => ({ ...p, aggregationSql: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="sem-term-refs">{t('dataSources:semanticsFieldReferencedColumns')}</Label>
                    <Input
                      id="sem-term-refs"
                      placeholder="db.schema.table.column"
                      value={termForm.referencedColumns}
                      onChange={(e) => setTermForm((p) => ({ ...p, referencedColumns: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="sem-term-currency">{t('dataSources:semanticsFieldCurrencyNote')}</Label>
                    <Input
                      id="sem-term-currency"
                      value={termForm.currencyNote}
                      onChange={(e) => setTermForm((p) => ({ ...p, currencyNote: e.target.value }))}
                    />
                  </div>
                  <div className="flex justify-end gap-2 sm:col-span-2">
                    <Button type="button" variant="secondary" size="sm" onClick={() => setShowTermForm(false)}>
                      {t('common:cancel')}
                    </Button>
                    <Button type="submit" size="sm" disabled={createTermMutation.isPending}>
                      {t('dataSources:semanticsSaveTerm')}
                    </Button>
                  </div>
                </form>
              )}

              <div className="space-y-2">
                {data.terms.map((term) => (
                  <div key={term.id} className="flex items-start justify-between gap-3 rounded-sm border border-border p-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium">{term.name}</span>
                        <span className="font-mono text-xs text-muted-foreground">{term.code}</span>
                        <Badge variant="outline">
                          {term.kind === 'metric'
                            ? t('dataSources:semanticsKindMetric')
                            : t('dataSources:semanticsKindTerm')}
                        </Badge>
                        {renderStatusBadge(term.status)}
                        {renderOriginBadge(term.sourceOrigin)}
                        {renderDriftBadge(term.driftStatus)}
                      </div>
                      <p className="text-xs text-muted-foreground">{term.definition}</p>
                      {(term.filterSql || term.aggregationSql) && (
                        <p className="font-mono text-xs text-muted-foreground">
                          {[term.aggregationSql, term.filterSql].filter(Boolean).join(' · ')}
                        </p>
                      )}
                      {term.currencyNote && (
                        <p className="text-xs text-muted-foreground">{term.currencyNote}</p>
                      )}
                    </div>
                    <div className="flex shrink-0 gap-1">
                      {term.status === 'draft' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => confirmMutation.mutate({ entryType: 'term', id: term.id })}
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          {t('dataSources:semanticsConfirmButton')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={t('common:delete')}
                        onClick={() => deleteMutation.mutate({ entryType: 'term', id: term.id })}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                ))}
                {data.terms.length === 0 && (
                  <p className="text-xs text-muted-foreground">{t('dataSources:semanticsEmptyTerms')}</p>
                )}
              </div>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
