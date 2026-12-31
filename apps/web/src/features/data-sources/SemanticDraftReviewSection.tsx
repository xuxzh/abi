import {
  SEMANTIC_COLUMN_ROLES,
  SEMANTIC_RELATION_CARDINALITIES,
  SEMANTIC_RELATION_JOIN_TYPES,
  type ConfirmSemanticEntryTarget,
  type SemanticCatalogManageResponse,
  type SemanticColumnEntry,
  type SemanticColumnRole,
  type SemanticDriftStatus,
  type SemanticEntryType,
  type SemanticRelationCardinality,
  type SemanticRelationEntry,
  type SemanticRelationJoinType,
  type SemanticSourceOrigin,
  type SemanticTableEntry,
  type SemanticTermEntry,
} from '@abi/shared';
import { Check, Pencil, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Input, Label } from '@/components/ui';

const SELECT_CLASS_NAME =
  'flex h-9 w-full rounded-sm border border-input bg-card px-3 py-1 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

const TEXTAREA_CLASS_NAME =
  'flex min-h-[68px] w-full rounded-sm border border-input bg-card px-3 py-2 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function splitCsv(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

type DraftItem =
  | { entryType: 'table'; key: string; entry: SemanticTableEntry }
  | { entryType: 'column'; key: string; entry: SemanticColumnEntry }
  | { entryType: 'relation'; key: string; entry: SemanticRelationEntry }
  | { entryType: 'term'; key: string; entry: SemanticTermEntry };

function collectDraftItems(data: SemanticCatalogManageResponse): DraftItem[] {
  const items: DraftItem[] = [];
  for (const t of data.tables) {
    if (t.status === 'draft') {
      items.push({ entryType: 'table', key: `table:${t.id}`, entry: t });
    }
  }
  for (const c of data.columns) {
    if (c.status === 'draft') {
      items.push({ entryType: 'column', key: `column:${c.id}`, entry: c });
    }
  }
  for (const r of data.relations) {
    if (r.status === 'draft') {
      items.push({ entryType: 'relation', key: `relation:${r.id}`, entry: r });
    }
  }
  for (const term of data.terms) {
    if (term.status === 'draft') {
      items.push({ entryType: 'term', key: `term:${term.id}`, entry: term });
    }
  }
  return items;
}

export interface DraftSaveHandlers {
  saveTable: (entry: SemanticTableEntry, patch: { displayName: string; description: string; aliases: string[] }) => Promise<void>;
  saveColumn: (entry: SemanticColumnEntry, patch: { displayName: string; description: string; aliases: string[]; semanticRole: SemanticColumnRole | null; unit: string | null }) => Promise<void>;
  saveRelation: (entry: SemanticRelationEntry, patch: { joinType: SemanticRelationJoinType; cardinality: SemanticRelationCardinality; description: string }) => Promise<void>;
  saveTerm: (entry: SemanticTermEntry, patch: { name: string; aliases: string[]; definition: string; filterSql: string | null; aggregationSql: string | null; unit: string | null; currencyNote: string | null }) => Promise<void>;
}

export function SemanticDraftReviewSection({
  data,
  isBusy,
  onConfirmBatch,
  onDelete,
  onSaveDraft,
}: {
  data: SemanticCatalogManageResponse;
  isBusy: boolean;
  onConfirmBatch: (entries: ConfirmSemanticEntryTarget[]) => void;
  onDelete: (entryType: SemanticEntryType, id: string) => void;
  onSaveDraft: DraftSaveHandlers;
}) {
  const { t } = useTranslation(['dataSources', 'common']);
  const draftItems = collectDraftItems(data);

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editTable, setEditTable] = useState({ displayName: '', description: '', aliases: '' });
  const [editColumn, setEditColumn] = useState({
    displayName: '',
    description: '',
    aliases: '',
    semanticRole: '' as '' | SemanticColumnRole,
    unit: '',
  });
  const [editRelation, setEditRelation] = useState({
    joinType: 'inner' as SemanticRelationJoinType,
    cardinality: 'many_to_one' as SemanticRelationCardinality,
    description: '',
  });
  const [editTerm, setEditTerm] = useState({
    name: '',
    aliases: '',
    definition: '',
    filterSql: '',
    aggregationSql: '',
    unit: '',
    currencyNote: '',
  });

  const validSelected = draftItems.filter((item) => selectedKeys.has(item.key));
  const allSelected = draftItems.length > 0 && validSelected.length === draftItems.length;

  function toggleAll() {
    if (allSelected) {
      setSelectedKeys(new Set());
    } else {
      setSelectedKeys(new Set(draftItems.map((i) => i.key)));
    }
  }

  function toggleOne(key: string) {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function startEdit(item: DraftItem) {
    setEditingKey(item.key);
    if (item.entryType === 'table') {
      setEditTable({
        displayName: item.entry.displayName,
        description: item.entry.description,
        aliases: item.entry.aliases.join(', '),
      });
    } else if (item.entryType === 'column') {
      setEditColumn({
        displayName: item.entry.displayName,
        description: item.entry.description,
        aliases: item.entry.aliases.join(', '),
        semanticRole: item.entry.semanticRole ?? '',
        unit: item.entry.unit ?? '',
      });
    } else if (item.entryType === 'relation') {
      setEditRelation({
        joinType: item.entry.joinType,
        cardinality: item.entry.cardinality,
        description: item.entry.description,
      });
    } else {
      setEditTerm({
        name: item.entry.name,
        aliases: item.entry.aliases.join(', '),
        definition: item.entry.definition,
        filterSql: item.entry.filterSql ?? '',
        aggregationSql: item.entry.aggregationSql ?? '',
        unit: item.entry.unit ?? '',
        currencyNote: item.entry.currencyNote ?? '',
      });
    }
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

  if (draftItems.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">{t('dataSources:semanticsDraftEmpty')}</p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border bg-muted/20 px-3 py-2">
        <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
          <input
            type="checkbox"
            checked={allSelected}
            onChange={toggleAll}
            aria-label={t('dataSources:semanticsDraftSelectAll')}
          />
          <span>
            {t('dataSources:semanticsDraftSelectAll')} ({validSelected.length}/{draftItems.length})
          </span>
        </label>
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            disabled={validSelected.length === 0 || isBusy}
            onClick={() => {
              onConfirmBatch(
                validSelected.map((item) => ({
                  entryType: item.entryType,
                  id: item.entry.id,
                })),
              );
              setSelectedKeys(new Set());
            }}
          >
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
            {t('dataSources:semanticsDraftConfirmSelected', { count: validSelected.length })}
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        {draftItems.map((item) => {
          const isEditing = editingKey === item.key;
          const isChecked = selectedKeys.has(item.key);

          return (
            <div key={item.key} className="space-y-2 rounded-sm border border-warning/40 bg-warning/5 p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={isChecked}
                    onChange={() => toggleOne(item.key)}
                    aria-label={item.key}
                  />
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="warning">{t('dataSources:semanticsStatusDraft')}</Badge>
                      {renderOriginBadge(item.entry.sourceOrigin)}
                      <Badge variant="secondary">{item.entryType}</Badge>
                      {renderDriftBadge(item.entry.driftStatus)}
                      <span className="text-xs text-muted-foreground">
                        {t('dataSources:semanticsDraftDiffHint')}
                      </span>
                    </div>

                    {item.entryType === 'table' && (
                      <div className="space-y-0.5">
                        <div className="text-sm font-medium">
                          {item.entry.displayName}{' '}
                          <span className="font-mono text-xs text-muted-foreground">
                            ({item.entry.schema}.{item.entry.table})
                          </span>
                        </div>
                        {item.entry.description && (
                          <p className="text-xs text-muted-foreground">{item.entry.description}</p>
                        )}
                      </div>
                    )}

                    {item.entryType === 'column' && (
                      <div className="space-y-0.5">
                        <div className="text-sm font-medium">
                          {item.entry.displayName}{' '}
                          <span className="font-mono text-xs text-muted-foreground">
                            ({item.entry.table}.{item.entry.column})
                          </span>
                        </div>
                        {item.entry.description && (
                          <p className="text-xs text-muted-foreground">{item.entry.description}</p>
                        )}
                        <p className="text-xs text-muted-foreground">
                          {[item.entry.semanticRole, item.entry.unit].filter(Boolean).join(' · ')}
                        </p>
                      </div>
                    )}

                    {item.entryType === 'relation' && (
                      <div className="space-y-0.5">
                        <div className="font-mono text-xs font-medium">
                          {item.entry.source.table}.{item.entry.source.column} →{' '}
                          {item.entry.target.table}.{item.entry.target.column} ({item.entry.joinType} ·{' '}
                          {item.entry.cardinality})
                        </div>
                        {item.entry.description && (
                          <p className="text-xs text-muted-foreground">{item.entry.description}</p>
                        )}
                      </div>
                    )}

                    {item.entryType === 'term' && (
                      <div className="space-y-0.5">
                        <div className="text-sm font-medium">
                          {item.entry.name}{' '}
                          <span className="font-mono text-xs text-muted-foreground">
                            ({item.entry.code})
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground">{item.entry.definition}</p>
                        {(item.entry.aggregationSql || item.entry.filterSql) && (
                          <p className="font-mono text-xs text-muted-foreground">
                            {[item.entry.aggregationSql, item.entry.filterSql]
                              .filter(Boolean)
                              .join(' · ')}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    aria-label={t('dataSources:semanticsDraftEditButton')}
                    onClick={() => (isEditing ? setEditingKey(null) : startEdit(item))}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    {t('dataSources:semanticsDraftEditButton')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() =>
                      onConfirmBatch([{ entryType: item.entryType, id: item.entry.id }])
                    }
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    {t('dataSources:semanticsConfirmButton')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={t('dataSources:semanticsDraftRejectButton')}
                    disabled={isBusy}
                    onClick={() => onDelete(item.entryType, item.entry.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>

              {isEditing && item.entryType === 'table' && (
                <form
                  className="grid gap-2 border-t border-border pt-2 sm:grid-cols-2"
                  onSubmit={async (e: FormEvent) => {
                    e.preventDefault();
                    await onSaveDraft.saveTable(item.entry, {
                      displayName: editTable.displayName.trim(),
                      description: editTable.description.trim(),
                      aliases: splitCsv(editTable.aliases),
                    });
                    setEditingKey(null);
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor={`edit-tbl-name-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldDisplayName')}
                    </Label>
                    <Input
                      id={`edit-tbl-name-${item.entry.id}`}
                      required
                      value={editTable.displayName}
                      onChange={(e) => setEditTable((p) => ({ ...p, displayName: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`edit-tbl-aliases-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldAliases')}
                    </Label>
                    <Input
                      id={`edit-tbl-aliases-${item.entry.id}`}
                      value={editTable.aliases}
                      onChange={(e) => setEditTable((p) => ({ ...p, aliases: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor={`edit-tbl-desc-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldDescription')}
                    </Label>
                    <Input
                      id={`edit-tbl-desc-${item.entry.id}`}
                      value={editTable.description}
                      onChange={(e) => setEditTable((p) => ({ ...p, description: e.target.value }))}
                    />
                  </div>
                  <div className="flex justify-end gap-2 sm:col-span-2">
                    <Button type="button" size="sm" variant="secondary" onClick={() => setEditingKey(null)}>
                      {t('common:cancel')}
                    </Button>
                    <Button type="submit" size="sm" disabled={isBusy}>
                      {t('dataSources:semanticsDraftSaveButton')}
                    </Button>
                  </div>
                </form>
              )}

              {isEditing && item.entryType === 'column' && (
                <form
                  className="grid gap-2 border-t border-border pt-2 sm:grid-cols-2"
                  onSubmit={async (e: FormEvent) => {
                    e.preventDefault();
                    await onSaveDraft.saveColumn(item.entry, {
                      displayName: editColumn.displayName.trim(),
                      description: editColumn.description.trim(),
                      aliases: splitCsv(editColumn.aliases),
                      semanticRole: editColumn.semanticRole === '' ? null : editColumn.semanticRole,
                      unit: editColumn.unit.trim() || null,
                    });
                    setEditingKey(null);
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor={`edit-col-name-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldDisplayName')}
                    </Label>
                    <Input
                      id={`edit-col-name-${item.entry.id}`}
                      required
                      value={editColumn.displayName}
                      onChange={(e) => setEditColumn((p) => ({ ...p, displayName: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`edit-col-role-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldRole')}
                    </Label>
                    <select
                      id={`edit-col-role-${item.entry.id}`}
                      className={SELECT_CLASS_NAME}
                      value={editColumn.semanticRole}
                      onChange={(e) =>
                        setEditColumn((p) => ({
                          ...p,
                          semanticRole: e.target.value as '' | SemanticColumnRole,
                        }))
                      }
                    >
                      <option value="">—</option>
                      {SEMANTIC_COLUMN_ROLES.map((role) => (
                        <option key={role} value={role}>
                          {role}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`edit-col-unit-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldUnit')}
                    </Label>
                    <Input
                      id={`edit-col-unit-${item.entry.id}`}
                      value={editColumn.unit}
                      onChange={(e) => setEditColumn((p) => ({ ...p, unit: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`edit-col-aliases-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldAliases')}
                    </Label>
                    <Input
                      id={`edit-col-aliases-${item.entry.id}`}
                      value={editColumn.aliases}
                      onChange={(e) => setEditColumn((p) => ({ ...p, aliases: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor={`edit-col-desc-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldDescription')}
                    </Label>
                    <Input
                      id={`edit-col-desc-${item.entry.id}`}
                      value={editColumn.description}
                      onChange={(e) => setEditColumn((p) => ({ ...p, description: e.target.value }))}
                    />
                  </div>
                  <div className="flex justify-end gap-2 sm:col-span-2">
                    <Button type="button" size="sm" variant="secondary" onClick={() => setEditingKey(null)}>
                      {t('common:cancel')}
                    </Button>
                    <Button type="submit" size="sm" disabled={isBusy}>
                      {t('dataSources:semanticsDraftSaveButton')}
                    </Button>
                  </div>
                </form>
              )}

              {isEditing && item.entryType === 'relation' && (
                <form
                  className="grid gap-2 border-t border-border pt-2 sm:grid-cols-2"
                  onSubmit={async (e: FormEvent) => {
                    e.preventDefault();
                    await onSaveDraft.saveRelation(item.entry, {
                      joinType: editRelation.joinType,
                      cardinality: editRelation.cardinality,
                      description: editRelation.description.trim(),
                    });
                    setEditingKey(null);
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor={`edit-rel-join-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldJoinType')}
                    </Label>
                    <select
                      id={`edit-rel-join-${item.entry.id}`}
                      className={SELECT_CLASS_NAME}
                      value={editRelation.joinType}
                      onChange={(e) =>
                        setEditRelation((p) => ({
                          ...p,
                          joinType: e.target.value as SemanticRelationJoinType,
                        }))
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
                    <Label htmlFor={`edit-rel-card-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldCardinality')}
                    </Label>
                    <select
                      id={`edit-rel-card-${item.entry.id}`}
                      className={SELECT_CLASS_NAME}
                      value={editRelation.cardinality}
                      onChange={(e) =>
                        setEditRelation((p) => ({
                          ...p,
                          cardinality: e.target.value as SemanticRelationCardinality,
                        }))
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
                    <Label htmlFor={`edit-rel-desc-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldDescription')}
                    </Label>
                    <Input
                      id={`edit-rel-desc-${item.entry.id}`}
                      value={editRelation.description}
                      onChange={(e) =>
                        setEditRelation((p) => ({ ...p, description: e.target.value }))
                      }
                    />
                  </div>
                  <div className="flex justify-end gap-2 sm:col-span-2">
                    <Button type="button" size="sm" variant="secondary" onClick={() => setEditingKey(null)}>
                      {t('common:cancel')}
                    </Button>
                    <Button type="submit" size="sm" disabled={isBusy}>
                      {t('dataSources:semanticsDraftSaveButton')}
                    </Button>
                  </div>
                </form>
              )}

              {isEditing && item.entryType === 'term' && (
                <form
                  className="grid gap-2 border-t border-border pt-2 sm:grid-cols-2"
                  onSubmit={async (e: FormEvent) => {
                    e.preventDefault();
                    await onSaveDraft.saveTerm(item.entry, {
                      name: editTerm.name.trim(),
                      aliases: splitCsv(editTerm.aliases),
                      definition: editTerm.definition.trim(),
                      filterSql: editTerm.filterSql.trim() || null,
                      aggregationSql: editTerm.aggregationSql.trim() || null,
                      unit: editTerm.unit.trim() || null,
                      currencyNote: editTerm.currencyNote.trim() || null,
                    });
                    setEditingKey(null);
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor={`edit-term-name-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldName')}
                    </Label>
                    <Input
                      id={`edit-term-name-${item.entry.id}`}
                      required
                      value={editTerm.name}
                      onChange={(e) => setEditTerm((p) => ({ ...p, name: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`edit-term-unit-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldUnit')}
                    </Label>
                    <Input
                      id={`edit-term-unit-${item.entry.id}`}
                      value={editTerm.unit}
                      onChange={(e) => setEditTerm((p) => ({ ...p, unit: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor={`edit-term-def-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldDefinition')}
                    </Label>
                    <textarea
                      id={`edit-term-def-${item.entry.id}`}
                      required
                      className={TEXTAREA_CLASS_NAME}
                      value={editTerm.definition}
                      onChange={(e) => setEditTerm((p) => ({ ...p, definition: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`edit-term-filter-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldFilterSql')}
                    </Label>
                    <Input
                      id={`edit-term-filter-${item.entry.id}`}
                      value={editTerm.filterSql}
                      onChange={(e) => setEditTerm((p) => ({ ...p, filterSql: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`edit-term-agg-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldAggregationSql')}
                    </Label>
                    <Input
                      id={`edit-term-agg-${item.entry.id}`}
                      value={editTerm.aggregationSql}
                      onChange={(e) =>
                        setEditTerm((p) => ({ ...p, aggregationSql: e.target.value }))
                      }
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor={`edit-term-currency-${item.entry.id}`}>
                      {t('dataSources:semanticsFieldCurrencyNote')}
                    </Label>
                    <Input
                      id={`edit-term-currency-${item.entry.id}`}
                      value={editTerm.currencyNote}
                      onChange={(e) =>
                        setEditTerm((p) => ({ ...p, currencyNote: e.target.value }))
                      }
                    />
                  </div>
                  <div className="flex justify-end gap-2 sm:col-span-2">
                    <Button type="button" size="sm" variant="secondary" onClick={() => setEditingKey(null)}>
                      {t('common:cancel')}
                    </Button>
                    <Button type="submit" size="sm" disabled={isBusy}>
                      {t('dataSources:semanticsDraftSaveButton')}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
