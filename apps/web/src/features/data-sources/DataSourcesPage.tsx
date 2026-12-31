import {
  DATA_SOURCE_DIALECTS,
  translateSharedMessage,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
  type DataSourceStatus,
  type DataSourceSummary,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Database, Plus, Power, PowerOff, RefreshCw, Trash2 } from 'lucide-react';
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
  Separator,
} from '@/components/ui';
import { ApiClientError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';
import { DataSourceAccessGrantsTab } from './DataSourceAccessGrantsTab';
import { DataSourceForm } from './DataSourceForm';
import { DataSourceSchemaScopeTab } from './DataSourceSchemaScopeTab';
import { DataSourceSemanticsTab } from './DataSourceSemanticsTab';
import {
  DemoSourceButtons,
  DemoSourceConfirmBanner,
  useDemoSourceMutations,
  type DemoPendingConfirm,
} from './DemoSourceControls';
import {
  DATA_SOURCES_QUERY_KEY,
  DATA_SOURCE_DIALECTS_QUERY_KEY,
  dataSourcesListQueryKey,
  deleteDataSource,
  disableDataSource,
  enableDataSource,
  fetchDataSources,
  fetchDialects,
} from './data-sources-api';

const SELECT_CLASS_NAME =
  'flex h-9 w-full rounded-sm border border-input bg-card px-3 py-1 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

type DetailTabId = 'connection' | 'scope' | 'semantics' | 'grants';

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function DataSourcesPage() {
  const { t } = useTranslation(['dataSources', 'common']);
  const locale = useUiStore((state) => state.locale);
  const queryClient = useQueryClient();
  const hasManagePermission = useAuthStore(
    (state) => state.user?.permissions.includes('data_source.manage') ?? false,
  );

  const [search, setSearch] = useState('');
  const [filterDialect, setFilterDialect] = useState<'all' | DataSourceDialect>('all');
  const [filterStatus, setFilterStatus] = useState<'all' | DataSourceStatus>('all');
  const [isCreating, setIsCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<DetailTabId>('connection');
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [demoConfirm, setDemoConfirm] = useState<DemoPendingConfirm>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const listFilters = {
    ...(filterDialect !== 'all' ? { dialect: filterDialect } : {}),
    ...(filterStatus !== 'all' ? { status: filterStatus } : {}),
    ...(search.trim() ? { search: search.trim() } : {}),
    page: 1,
    pageSize: 50,
  };

  const dialectsQuery = useQuery({
    queryKey: DATA_SOURCE_DIALECTS_QUERY_KEY,
    queryFn: ({ signal }) => fetchDialects(signal),
    staleTime: 60_000,
  });

  const listQuery = useQuery({
    queryKey: dataSourcesListQueryKey(listFilters),
    queryFn: ({ signal }) => fetchDataSources(listFilters, signal),
  });

  const demoExistenceQuery = useQuery({
    queryKey: dataSourcesListQueryKey({ isDemo: true, page: 1, pageSize: 1 }),
    queryFn: ({ signal }) => fetchDataSources({ isDemo: true, page: 1, pageSize: 1 }, signal),
    enabled: hasManagePermission,
  });

  const items = listQuery.data?.items ?? [];
  const dialects = dialectsQuery.data ?? [];
  const hasDemoSource =
    (demoExistenceQuery.data?.total ?? 0) > 0 ||
    (demoExistenceQuery.data?.items.some((item) => item.isDemo) ?? false) ||
    items.some((item) => item.isDemo);

  const demoMutations = useDemoSourceMutations({
    onProvisionSuccess: (res) => {
      setDemoConfirm(null);
      setActionError(null);
      setIsCreating(false);
      setSelectedId(res.dataSource.id);
      setActionSuccess(
        t(
          res.created ? 'dataSources:demoEnableSuccess' : 'dataSources:demoRebuildSuccess',
          {
            tables: res.tableCount,
            approved: res.approvedColumnCount,
            excluded: res.excludedSensitiveColumnCount,
          },
        ),
      );
    },
    onRemoveSuccess: (res) => {
      setDemoConfirm(null);
      setActionError(null);
      if (res.dataSourceId && selectedId === res.dataSourceId) {
        setSelectedId(null);
      }
      setActionSuccess(
        t('dataSources:demoRemoveSuccess', {
          grants: res.revokedGrantCount,
          tables: res.tablesDropped,
        }),
      );
    },
    onError: (message) => {
      setDemoConfirm(null);
      setActionSuccess(null);
      setActionError(message);
    },
  });

  const effectiveSelected =
    !isCreating && selectedId !== null
      ? (items.find((item) => item.id === selectedId) ?? null)
      : !isCreating
        ? (items[0] ?? null)
        : null;

  const statusMutation = useMutation({
    mutationFn: ({ id, enable }: { id: string; enable: boolean }) =>
      enable ? enableDataSource(id) : disableDataSource(id),
    onSuccess: (updated) => {
      setActionError(null);
      setActionSuccess(
        updated.status === 'active'
          ? t('dataSources:enabledSuccess')
          : t('dataSources:disabledSuccess'),
      );
      void queryClient.invalidateQueries({ queryKey: DATA_SOURCES_QUERY_KEY });
    },
    onError: (err) => {
      setActionSuccess(null);
      setActionError(extractErrorMessage(err));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteDataSource(id),
    onSuccess: (res) => {
      setActionError(null);
      setActionSuccess(t('dataSources:deletedSuccess', { count: res.revokedGrantCount }));
      setConfirmingDeleteId(null);
      if (selectedId === res.id) {
        setSelectedId(null);
      }
      void queryClient.invalidateQueries({ queryKey: DATA_SOURCES_QUERY_KEY });
    },
    onError: (err) => {
      setActionSuccess(null);
      setActionError(extractErrorMessage(err));
    },
  });

  function handleSaved(saved: DataSourceSummary): void {
    const wasCreating = isCreating;
    setIsCreating(false);
    setSelectedId(saved.id);
    setActiveTab('connection');
    setActionError(null);
    setActionSuccess(
      wasCreating ? t('dataSources:createdSuccess') : t('dataSources:updatedSuccess'),
    );
    void queryClient.invalidateQueries({ queryKey: DATA_SOURCES_QUERY_KEY });
  }

  function verificationBadge(ds: DataSourceSummary) {
    if (ds.connectionVerificationStatus === 'verified') {
      return <Badge variant="success">{t('dataSources:statusVerified')}</Badge>;
    }
    if (ds.connectionVerificationStatus === 'failed') {
      return <Badge variant="destructive">{t('dataSources:statusTestFailed')}</Badge>;
    }
    return <Badge variant="secondary">{t('dataSources:statusUnverified')}</Badge>;
  }

  function egressPolicyBadge(policy: DataSourceEgressPolicy) {
    if (policy === 'metadata_only') {
      return <Badge variant="warning">{t('dataSources:egressBadgeMetadataOnly')}</Badge>;
    }
    if (policy === 'controlled_detail') {
      return <Badge variant="outline">{t('dataSources:egressBadgeControlledDetail')}</Badge>;
    }
    return <Badge variant="secondary">{t('dataSources:egressBadgeControlledAggregate')}</Badge>;
  }

  const detailTabs: Array<{ id: DetailTabId; label: string }> = [
    { id: 'connection', label: t('dataSources:tabConnection') },
    ...(effectiveSelected?.canManage
      ? [
          { id: 'scope' as const, label: t('dataSources:tabScope') },
          { id: 'semantics' as const, label: t('dataSources:tabSemantics') },
          { id: 'grants' as const, label: t('dataSources:tabGrants') },
        ]
      : []),
  ];

  const effectiveTab: DetailTabId = detailTabs.some((tab) => tab.id === activeTab)
    ? activeTab
    : 'connection';

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">{t('dataSources:title')}</h2>
          <p className="text-sm text-muted-foreground">{t('dataSources:subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasManagePermission && (
            <DemoSourceButtons
              hasDemoSource={hasDemoSource}
              isPending={demoMutations.isPending}
              onEnable={() => {
                setActionError(null);
                setActionSuccess(null);
                demoMutations.provisionMutation.mutate();
              }}
              onRequestConfirm={(mode) => {
                setActionError(null);
                setActionSuccess(null);
                setDemoConfirm(mode);
              }}
            />
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              void queryClient.invalidateQueries({ queryKey: DATA_SOURCES_QUERY_KEY });
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {t('dataSources:refresh')}
          </Button>
          {hasManagePermission && (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setIsCreating(true);
                setConfirmingDeleteId(null);
                setActionError(null);
                setActionSuccess(null);
              }}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              {t('dataSources:createButton')}
            </Button>
          )}
        </div>
      </div>

      {actionError && <Alert variant="destructive">{actionError}</Alert>}
      {actionSuccess && (
        <Alert className="border-success/40 bg-success/10 text-success">{actionSuccess}</Alert>
      )}
      <DemoSourceConfirmBanner
        mode={demoConfirm}
        isPending={demoMutations.isPending}
        onCancel={() => setDemoConfirm(null)}
        onConfirmRebuild={() => demoMutations.provisionMutation.mutate()}
        onConfirmRemove={() => demoMutations.removeMutation.mutate()}
      />

      <div className="grid gap-6 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-4">
          <Card>
            <CardContent className="space-y-3 pt-4">
              <Input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('dataSources:searchPlaceholder')}
                aria-label={t('dataSources:searchPlaceholder')}
              />
              <div className="grid grid-cols-2 gap-2">
                <select
                  aria-label={t('dataSources:filterDialect')}
                  className={SELECT_CLASS_NAME}
                  value={filterDialect}
                  onChange={(e) =>
                    setFilterDialect(e.target.value as 'all' | DataSourceDialect)
                  }
                >
                  <option value="all">{t('dataSources:filterAllDialects')}</option>
                  {DATA_SOURCE_DIALECTS.map((d) => (
                    <option key={d} value={d}>
                      {translateSharedMessage(locale, `dialect.${d}`)}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={t('dataSources:filterStatus')}
                  className={SELECT_CLASS_NAME}
                  value={filterStatus}
                  onChange={(e) =>
                    setFilterStatus(e.target.value as 'all' | DataSourceStatus)
                  }
                >
                  <option value="all">{t('dataSources:filterAllStatuses')}</option>
                  <option value="active">{t('dataSources:statusActive')}</option>
                  <option value="disabled">{t('dataSources:statusDisabled')}</option>
                </select>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">{t('dataSources:listTitle')}</CardTitle>
              <CardDescription>
                {t('dataSources:listTotal', { count: listQuery.data?.total ?? 0 })}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              {listQuery.isLoading ? (
                <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
              ) : listQuery.isError ? (
                <Alert variant="destructive">{extractErrorMessage(listQuery.error)}</Alert>
              ) : items.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('dataSources:emptyList')}</p>
              ) : (
                items.map((ds) => {
                  const selected = effectiveSelected?.id === ds.id;
                  return (
                    <button
                      key={ds.id}
                      type="button"
                      onClick={() => {
                        setIsCreating(false);
                        setSelectedId(ds.id);
                        setConfirmingDeleteId(null);
                        setActionError(null);
                        setActionSuccess(null);
                      }}
                      className={`w-full rounded-sm border p-3 text-left transition-colors ${
                        selected
                          ? 'border-primary bg-accent/50'
                          : 'border-border bg-card hover:bg-muted/40'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <span className="truncate text-sm font-medium text-foreground">
                              {ds.name}
                            </span>
                          </div>
                          <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                            {ds.connectionConfig.host}:{ds.connectionConfig.port}/
                            {ds.connectionConfig.database}
                          </p>
                        </div>
                        <Badge variant={ds.status === 'active' ? 'success' : 'secondary'}>
                          {ds.status === 'active'
                            ? t('dataSources:statusActive')
                            : t('dataSources:statusDisabled')}
                        </Badge>
                      </div>

                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline">
                          {translateSharedMessage(locale, `dialect.${ds.dialect}`)}
                        </Badge>
                        {ds.isDemo && <Badge variant="warning">{t('dataSources:demoBadge')}</Badge>}
                        {!ds.dialectAvailable && (
                          <Badge variant="destructive">
                            {t('dataSources:driverUnavailableBadge')}
                          </Badge>
                        )}
                        {verificationBadge(ds)}
                        {egressPolicyBadge(ds.egressPolicy)}
                        {!ds.allowExport && (
                          <Badge variant="outline">{t('dataSources:exportDisabledBadge')}</Badge>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </CardContent>
          </Card>
        </div>

        <div className="lg:col-span-8">
          {isCreating ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">{t('dataSources:createTitle')}</CardTitle>
                <CardDescription>{t('dataSources:createDescription')}</CardDescription>
              </CardHeader>
              <CardContent>
                <DataSourceForm
                  key="create"
                  mode="create"
                  dialects={dialects}
                  onSaved={handleSaved}
                  onCancel={() => setIsCreating(false)}
                />
              </CardContent>
            </Card>
          ) : effectiveSelected ? (
            <Card>
              <CardHeader className="space-y-3">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="text-base">{effectiveSelected.name}</CardTitle>
                      <Badge variant="outline">
                        {translateSharedMessage(locale, `dialect.${effectiveSelected.dialect}`)}
                      </Badge>
                      <Badge
                        variant={effectiveSelected.status === 'active' ? 'success' : 'secondary'}
                      >
                        {effectiveSelected.status === 'active'
                          ? t('dataSources:statusActive')
                          : t('dataSources:statusDisabled')}
                      </Badge>
                      {effectiveSelected.isDemo && (
                        <Badge variant="warning">{t('dataSources:demoBadge')}</Badge>
                      )}
                      {effectiveSelected.canManage && (
                        <Badge variant="outline">{t('dataSources:capManage')}</Badge>
                      )}
                      {effectiveSelected.canUse && (
                        <Badge variant="outline">{t('dataSources:capUse')}</Badge>
                      )}
                      {egressPolicyBadge(effectiveSelected.egressPolicy)}
                      {!effectiveSelected.allowExport && (
                        <Badge variant="outline">{t('dataSources:exportDisabledBadge')}</Badge>
                      )}
                    </div>
                    <CardDescription className="font-mono text-xs">
                      {effectiveSelected.connectionConfig.host}:
                      {effectiveSelected.connectionConfig.port}/
                      {effectiveSelected.connectionConfig.database}
                      {effectiveSelected.lastTestedAt
                        ? ` · ${t('dataSources:lastTestedAt', {
                            time: new Date(effectiveSelected.lastTestedAt).toLocaleString(),
                          })}`
                        : ''}
                    </CardDescription>
                  </div>

                  {effectiveSelected.canManage && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={statusMutation.isPending}
                        onClick={() =>
                          statusMutation.mutate({
                            id: effectiveSelected.id,
                            enable: effectiveSelected.status !== 'active',
                          })
                        }
                      >
                        {effectiveSelected.status === 'active' ? (
                          <>
                            <PowerOff className="h-3.5 w-3.5" aria-hidden="true" />
                            {t('dataSources:disableButton')}
                          </>
                        ) : (
                          <>
                            <Power className="h-3.5 w-3.5" aria-hidden="true" />
                            {t('dataSources:enableButton')}
                          </>
                        )}
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        onClick={() => setConfirmingDeleteId(effectiveSelected.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        {t('dataSources:deleteButton')}
                      </Button>
                    </div>
                  )}
                </div>

                {confirmingDeleteId === effectiveSelected.id && (
                  <Alert variant="destructive" className="space-y-3">
                    <p className="text-xs">
                      {t('dataSources:deleteConfirmMessage', { name: effectiveSelected.name })}
                    </p>
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setConfirmingDeleteId(null)}
                      >
                        {t('common:cancel')}
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={deleteMutation.isPending}
                        onClick={() => deleteMutation.mutate(effectiveSelected.id)}
                      >
                        {t('dataSources:deleteConfirmButton')}
                      </Button>
                    </div>
                  </Alert>
                )}

                {!effectiveSelected.dialectAvailable && (
                  <Alert variant="destructive" className="text-xs">
                    {t('dataSources:driverUnavailableNotice', {
                      dialect: translateSharedMessage(
                        locale,
                        `dialect.${effectiveSelected.dialect}`,
                      ),
                      reason: translateSharedMessage(
                        locale,
                        `dialect.reason.${effectiveSelected.dialectUnavailableReasonCode ?? 'DRIVER_NOT_INSTALLED'}`,
                      ),
                    })}
                  </Alert>
                )}

                <div role="tablist" className="flex items-center gap-1 border-b border-border">
                  {detailTabs.map((tab) => {
                    const isActive = effectiveTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        onClick={() => setActiveTab(tab.id)}
                        className={`border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                          isActive
                            ? 'border-primary text-primary'
                            : 'border-transparent text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>
              </CardHeader>

              <CardContent>
                {effectiveTab === 'connection' ? (
                  effectiveSelected.canManage ? (
                    <DataSourceForm
                      key={`${effectiveSelected.id}-${effectiveSelected.configVersion}`}
                      mode="edit"
                      dialects={dialects}
                      initialDataSource={effectiveSelected}
                      onSaved={handleSaved}
                    />
                  ) : (
                    <div className="space-y-3 text-sm">
                      <p className="text-xs text-muted-foreground">
                        {t('dataSources:useOnlyNotice')}
                      </p>
                      <Separator />
                      <dl className="grid gap-3 sm:grid-cols-2">
                        <div>
                          <dt className="text-xs text-muted-foreground">{t('dataSources:fieldHost')}</dt>
                          <dd className="font-mono text-sm">{effectiveSelected.connectionConfig.host}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">{t('dataSources:fieldPort')}</dt>
                          <dd className="font-mono text-sm">{effectiveSelected.connectionConfig.port}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('dataSources:fieldDatabase')}
                          </dt>
                          <dd className="font-mono text-sm">
                            {effectiveSelected.connectionConfig.database}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('dataSources:fieldDefaultSchema')}
                          </dt>
                          <dd className="font-mono text-sm">
                            {effectiveSelected.connectionConfig.defaultSchema ?? '-'}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  )
                ) : effectiveTab === 'scope' ? (
                  <DataSourceSchemaScopeTab dataSource={effectiveSelected} />
                ) : effectiveTab === 'semantics' ? (
                  <DataSourceSemanticsTab dataSource={effectiveSelected} />
                ) : (
                  <DataSourceAccessGrantsTab
                    dataSourceId={effectiveSelected.id}
                    dataSourceName={effectiveSelected.name}
                  />
                )}
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardContent className="py-12 text-center text-sm text-muted-foreground">
                {t('dataSources:selectHint')}
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
