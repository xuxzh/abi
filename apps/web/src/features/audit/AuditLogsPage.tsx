import type {
  AccessAuditOutcome,
  OperationAuditItem,
  OperationAuditOutcome,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, RotateCcw, Search, Trash2 } from 'lucide-react';
import { Fragment, useState, type FormEvent } from 'react';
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
import {
  fetchAccessAuditLogs,
  fetchOperationAuditLogs,
  purgeExpiredAuditLogs,
  type AccessAuditFilterParams,
  type OperationAuditFilterParams,
} from './audit-api';

type AuditTab = 'operations' | 'access';

const DEFAULT_PAGE_SIZE = 20;

const EMPTY_OP_FILTER: OperationAuditFilterParams = {
  from: '',
  to: '',
  actor: '',
  action: '',
  outcome: '',
  traceId: '',
  page: 1,
  pageSize: DEFAULT_PAGE_SIZE,
};

const EMPTY_ACCESS_FILTER: AccessAuditFilterParams = {
  from: '',
  to: '',
  username: '',
  eventType: '',
  outcome: '',
  traceId: '',
  page: 1,
  pageSize: DEFAULT_PAGE_SIZE,
};

function formatDateTime(value: string, locale: string): string {
  try {
    return new Date(value).toLocaleString(locale);
  } catch {
    return value;
  }
}

export function AuditLogsPage() {
  const { t, i18n } = useTranslation(['settings', 'common']);
  const queryClient = useQueryClient();
  const canPurge = useAuthStore((state) =>
    Boolean(state.user?.permissions.includes('system.settings.write')),
  );

  const [tab, setTab] = useState<AuditTab>('operations');
  const [opDraft, setOpDraft] = useState<OperationAuditFilterParams>(EMPTY_OP_FILTER);
  const [opApplied, setOpApplied] = useState<OperationAuditFilterParams>(EMPTY_OP_FILTER);
  const [accessDraft, setAccessDraft] = useState<AccessAuditFilterParams>(EMPTY_ACCESS_FILTER);
  const [accessApplied, setAccessApplied] =
    useState<AccessAuditFilterParams>(EMPTY_ACCESS_FILTER);
  const [expandedDetailId, setExpandedDetailId] = useState<string | null>(null);
  const [purgeBanner, setPurgeBanner] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const operationsQuery = useQuery({
    queryKey: ['audit', 'operations', opApplied],
    queryFn: ({ signal }) => fetchOperationAuditLogs(opApplied, signal),
    enabled: tab === 'operations',
    retry: false,
  });

  const accessQuery = useQuery({
    queryKey: ['audit', 'access', accessApplied],
    queryFn: ({ signal }) => fetchAccessAuditLogs(accessApplied, signal),
    enabled: tab === 'access',
    retry: false,
  });

  const purgeMutation = useMutation({
    mutationFn: () => purgeExpiredAuditLogs(),
    onSuccess: (result) => {
      setPurgeBanner({
        type: 'success',
        message: t('settings:auditPurgeResult', {
          days: result.retentionDays,
          ops: result.deletedOperations,
          access: result.deletedAccess,
        }),
      });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
    onError: (error) => {
      setPurgeBanner({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    },
  });

  function renderOutcomeBadge(outcome: OperationAuditOutcome | AccessAuditOutcome) {
    if (outcome === 'allowed') {
      return <Badge variant="secondary">{t('settings:auditOutcomeAllowed')}</Badge>;
    }
    if (outcome === 'denied') {
      return <Badge variant="destructive">{t('settings:auditOutcomeDenied')}</Badge>;
    }
    return <Badge variant="outline">{t('settings:auditOutcomeFailed')}</Badge>;
  }

  function handleOpSearch(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setExpandedDetailId(null);
    const next = { ...opDraft, page: 1 };
    if (JSON.stringify(next) === JSON.stringify(opApplied)) {
      void operationsQuery.refetch();
      return;
    }
    setOpApplied(next);
  }

  function handleAccessSearch(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const next = { ...accessDraft, page: 1 };
    if (JSON.stringify(next) === JSON.stringify(accessApplied)) {
      void accessQuery.refetch();
      return;
    }
    setAccessApplied(next);
  }

  function handlePurgeClick(): void {
    if (typeof window !== 'undefined' && !window.confirm(t('settings:auditPurgeConfirm'))) {
      return;
    }
    setPurgeBanner(null);
    purgeMutation.mutate();
  }

  const activeQuery = tab === 'operations' ? operationsQuery : accessQuery;
  const total = activeQuery.data?.total ?? 0;
  const page = tab === 'operations' ? opApplied.page : accessApplied.page;
  const totalPages = Math.max(1, Math.ceil(total / DEFAULT_PAGE_SIZE));

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <CardTitle>{t('settings:auditTitle')}</CardTitle>
          <CardDescription>{t('settings:auditDescription')}</CardDescription>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant={tab === 'operations' ? 'default' : 'secondary'}
            size="sm"
            onClick={() => {
              setTab('operations');
              setExpandedDetailId(null);
            }}
          >
            {t('settings:auditOperationTab')}
          </Button>
          <Button
            type="button"
            variant={tab === 'access' ? 'default' : 'secondary'}
            size="sm"
            onClick={() => {
              setTab('access');
              setExpandedDetailId(null);
            }}
          >
            {t('settings:auditAccessTab')}
          </Button>

          {canPurge && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={purgeMutation.isPending}
              onClick={handlePurgeClick}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              {purgeMutation.isPending ? t('settings:auditPurging') : t('settings:auditPurgeButton')}
            </Button>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {purgeBanner && (
          <Alert variant={purgeBanner.type === 'error' ? 'destructive' : 'default'}>
            {purgeBanner.message}
          </Alert>
        )}

        {tab === 'operations' ? (
          <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" onSubmit={handleOpSearch}>
            <div className="space-y-1">
              <Label htmlFor="op-from">{t('settings:auditFilterFrom')}</Label>
              <Input
                id="op-from"
                type="datetime-local"
                value={opDraft.from ?? ''}
                onChange={(e) => setOpDraft({ ...opDraft, from: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="op-to">{t('settings:auditFilterTo')}</Label>
              <Input
                id="op-to"
                type="datetime-local"
                value={opDraft.to ?? ''}
                onChange={(e) => setOpDraft({ ...opDraft, to: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="op-actor">{t('settings:auditFilterActor')}</Label>
              <Input
                id="op-actor"
                value={opDraft.actor ?? ''}
                onChange={(e) => setOpDraft({ ...opDraft, actor: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="op-action">{t('settings:auditFilterAction')}</Label>
              <Input
                id="op-action"
                value={opDraft.action ?? ''}
                onChange={(e) => setOpDraft({ ...opDraft, action: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="op-outcome">{t('settings:auditFilterOutcome')}</Label>
              <select
                id="op-outcome"
                value={opDraft.outcome ?? ''}
                onChange={(e) =>
                  setOpDraft({ ...opDraft, outcome: e.target.value as OperationAuditOutcome | '' })
                }
                className="flex h-9 w-full rounded-[var(--radius)] border border-input bg-background px-3 py-1 text-sm shadow-xs"
              >
                <option value="">{t('settings:auditFilterOutcomeAll')}</option>
                <option value="allowed">{t('settings:auditOutcomeAllowed')}</option>
                <option value="denied">{t('settings:auditOutcomeDenied')}</option>
                <option value="failed">{t('settings:auditOutcomeFailed')}</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="op-trace-id">{t('settings:auditFilterTraceId')}</Label>
              <Input
                id="op-trace-id"
                value={opDraft.traceId ?? ''}
                onChange={(e) => setOpDraft({ ...opDraft, traceId: e.target.value })}
              />
            </div>
            <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-3">
              <Button type="submit" size="sm">
                <Search className="h-3.5 w-3.5" aria-hidden="true" />
                {t('settings:auditSearch')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setOpDraft(EMPTY_OP_FILTER);
                  setOpApplied(EMPTY_OP_FILTER);
                  setExpandedDetailId(null);
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                {t('settings:auditReset')}
              </Button>
            </div>
          </form>
        ) : (
          <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" onSubmit={handleAccessSearch}>
            <div className="space-y-1">
              <Label htmlFor="acc-from">{t('settings:auditFilterFrom')}</Label>
              <Input
                id="acc-from"
                type="datetime-local"
                value={accessDraft.from ?? ''}
                onChange={(e) => setAccessDraft({ ...accessDraft, from: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="acc-to">{t('settings:auditFilterTo')}</Label>
              <Input
                id="acc-to"
                type="datetime-local"
                value={accessDraft.to ?? ''}
                onChange={(e) => setAccessDraft({ ...accessDraft, to: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="acc-username">{t('settings:auditFilterUsername')}</Label>
              <Input
                id="acc-username"
                value={accessDraft.username ?? ''}
                onChange={(e) => setAccessDraft({ ...accessDraft, username: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="acc-event-type">{t('settings:auditFilterEventType')}</Label>
              <Input
                id="acc-event-type"
                value={accessDraft.eventType ?? ''}
                onChange={(e) => setAccessDraft({ ...accessDraft, eventType: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="acc-outcome">{t('settings:auditFilterOutcome')}</Label>
              <select
                id="acc-outcome"
                value={accessDraft.outcome ?? ''}
                onChange={(e) =>
                  setAccessDraft({
                    ...accessDraft,
                    outcome: e.target.value as AccessAuditOutcome | '',
                  })
                }
                className="flex h-9 w-full rounded-[var(--radius)] border border-input bg-background px-3 py-1 text-sm shadow-xs"
              >
                <option value="">{t('settings:auditFilterOutcomeAll')}</option>
                <option value="allowed">{t('settings:auditOutcomeAllowed')}</option>
                <option value="denied">{t('settings:auditOutcomeDenied')}</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="acc-trace-id">{t('settings:auditFilterTraceId')}</Label>
              <Input
                id="acc-trace-id"
                value={accessDraft.traceId ?? ''}
                onChange={(e) => setAccessDraft({ ...accessDraft, traceId: e.target.value })}
              />
            </div>
            <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-3">
              <Button type="submit" size="sm">
                <Search className="h-3.5 w-3.5" aria-hidden="true" />
                {t('settings:auditSearch')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setAccessDraft(EMPTY_ACCESS_FILTER);
                  setAccessApplied(EMPTY_ACCESS_FILTER);
                }}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                {t('settings:auditReset')}
              </Button>
            </div>
          </form>
        )}

        {activeQuery.isLoading ? (
          <p className="py-6 text-sm text-muted-foreground">{t('settings:auditLoading')}</p>
        ) : activeQuery.isError ? (
          <Alert variant="destructive">
            {t('settings:auditLoadFailed', {
              message:
                activeQuery.error instanceof Error
                  ? activeQuery.error.message
                  : String(activeQuery.error),
            })}
          </Alert>
        ) : tab === 'operations' ? (
          operationsQuery.data && operationsQuery.data.items.length > 0 ? (
            <div className="overflow-x-auto border border-border">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t('settings:auditColTime')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings:auditColActor')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings:auditColAction')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings:auditColResource')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings:auditColOutcome')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings:auditColTraceId')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings:auditColDetail')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {operationsQuery.data.items.map((item: OperationAuditItem) => {
                    const isExpanded = expandedDetailId === item.id;
                    return (
                      <Fragment key={item.id}>
                        <tr>
                          <td className="whitespace-nowrap px-3 py-2 font-mono">
                            {formatDateTime(item.occurredAt, i18n.language)}
                          </td>
                          <td className="px-3 py-2">{item.actorUsername ?? '-'}</td>
                          <td className="px-3 py-2 font-mono">{item.action}</td>
                          <td className="px-3 py-2 font-mono">
                            {item.resourceKind
                              ? `${item.resourceKind}${item.resourceId ? `:${item.resourceId}` : ''}`
                              : '-'}
                          </td>
                          <td className="px-3 py-2">{renderOutcomeBadge(item.outcome)}</td>
                          <td className="max-w-[140px] truncate px-3 py-2 font-mono" title={item.traceId ?? undefined}>
                            {item.traceId ?? '-'}
                          </td>
                          <td className="px-3 py-2">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setExpandedDetailId(isExpanded ? null : item.id)}
                            >
                              {isExpanded
                                ? t('settings:auditHideDetail')
                                : t('settings:auditViewDetail')}
                            </Button>
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr className="bg-muted/20">
                            <td colSpan={7} className="px-3 py-3">
                              <p className="mb-1 text-xs font-medium text-muted-foreground">
                                {t('settings:auditDetailTitle')}
                              </p>
                              <pre className="max-h-60 overflow-auto rounded-[var(--radius)] border border-border bg-background p-3 text-xs">
                                {item.detail
                                  ? JSON.stringify(item.detail, null, 2)
                                  : t('settings:auditDetailEmpty')}
                              </pre>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="py-6 text-sm text-muted-foreground">{t('settings:auditEmpty')}</p>
          )
        ) : accessQuery.data && accessQuery.data.items.length > 0 ? (
          <div className="overflow-x-auto border border-border">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">{t('settings:auditColTime')}</th>
                  <th className="px-3 py-2 font-medium">{t('settings:auditColEventType')}</th>
                  <th className="px-3 py-2 font-medium">{t('settings:auditColUsername')}</th>
                  <th className="px-3 py-2 font-medium">{t('settings:auditColOutcome')}</th>
                  <th className="px-3 py-2 font-medium">{t('settings:auditColReason')}</th>
                  <th className="px-3 py-2 font-medium">{t('settings:auditColIp')}</th>
                  <th className="px-3 py-2 font-medium">{t('settings:auditColTraceId')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {accessQuery.data.items.map((item) => (
                  <tr key={item.id}>
                    <td className="whitespace-nowrap px-3 py-2 font-mono">
                      {formatDateTime(item.occurredAt, i18n.language)}
                    </td>
                    <td className="px-3 py-2 font-mono">{item.eventType}</td>
                    <td className="px-3 py-2">{item.usernameAttempted ?? '-'}</td>
                    <td className="px-3 py-2">{renderOutcomeBadge(item.outcome)}</td>
                    <td className="px-3 py-2 font-mono">{item.reasonCode ?? '-'}</td>
                    <td className="px-3 py-2 font-mono">{item.ipAddress ?? '-'}</td>
                    <td className="max-w-[140px] truncate px-3 py-2 font-mono" title={item.traceId ?? undefined}>
                      {item.traceId ?? '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="py-6 text-sm text-muted-foreground">{t('settings:auditEmpty')}</p>
        )}

        <div className="flex items-center justify-between pt-2 text-xs text-muted-foreground">
          <span>
            {t('settings:auditPageInfo', { page, totalPages, total })}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={page <= 1 || activeQuery.isFetching}
              onClick={() => {
                if (tab === 'operations') {
                  setOpApplied({ ...opApplied, page: Math.max(1, opApplied.page - 1) });
                } else {
                  setAccessApplied({
                    ...accessApplied,
                    page: Math.max(1, accessApplied.page - 1),
                  });
                }
              }}
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              {t('settings:auditPrevPage')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={page >= totalPages || activeQuery.isFetching}
              onClick={() => {
                if (tab === 'operations') {
                  setOpApplied({ ...opApplied, page: Math.min(totalPages, opApplied.page + 1) });
                } else {
                  setAccessApplied({
                    ...accessApplied,
                    page: Math.min(totalPages, accessApplied.page + 1),
                  });
                }
              }}
            >
              {t('settings:auditNextPage')}
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
