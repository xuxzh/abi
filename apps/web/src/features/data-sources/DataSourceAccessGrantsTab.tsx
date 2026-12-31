import {
  translateSharedMessage,
  type ResourceGrantAction,
  type ResourceGrantItem,
  type ResourceGrantStatusFilter,
  type ResourceSubjectType,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, ShieldAlert } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Badge, Button, Input, Label, Separator } from '@/components/ui';
import {
  RESOURCE_GRANTS_QUERY_KEY,
  RESOURCE_GRANT_SUBJECTS_QUERY_KEY,
  createResourceGrant,
  fetchResourceGrantSubjects,
  fetchResourceGrants,
  resourceGrantsListQueryKey,
  revokeResourceGrant,
} from '@/features/resource-grants/resource-grants-api';
import { ApiClientError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';

const SELECT_CLASS_NAME =
  'flex h-9 w-full rounded-sm border border-input bg-card px-3 py-1 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface DataSourceAccessGrantsTabProps {
  readonly dataSourceId: string;
  readonly dataSourceName: string;
}

export function DataSourceAccessGrantsTab({
  dataSourceId,
  dataSourceName,
}: DataSourceAccessGrantsTabProps) {
  const { t } = useTranslation(['dataSources', 'settings', 'common']);
  const locale = useUiStore((state) => state.locale);
  const queryClient = useQueryClient();
  const canManageRoles = useAuthStore(
    (state) => state.user?.permissions.includes('role.manage') ?? false,
  );

  const [subjectType, setSubjectType] = useState<ResourceSubjectType>('user');
  const [subjectId, setSubjectId] = useState('');
  const [action, setAction] = useState<ResourceGrantAction>('use');
  const [filterStatus, setFilterStatus] = useState<ResourceGrantStatusFilter>('active');
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);

  const listFilters = {
    resourceKind: 'data_source' as const,
    resourceId: dataSourceId,
    status: filterStatus,
    page: 1,
    pageSize: 50,
  };

  const subjectsQuery = useQuery({
    queryKey: RESOURCE_GRANT_SUBJECTS_QUERY_KEY,
    queryFn: ({ signal }) => fetchResourceGrantSubjects(signal),
    enabled: canManageRoles,
  });

  const grantsQuery = useQuery({
    queryKey: resourceGrantsListQueryKey(listFilters),
    queryFn: ({ signal }) => fetchResourceGrants(listFilters, signal),
    enabled: canManageRoles,
  });

  const createMutation = useMutation({
    mutationFn: createResourceGrant,
    onSuccess: () => {
      setFeedbackError(null);
      setFeedbackSuccess(t('settings:grantCreated'));
      void queryClient.invalidateQueries({ queryKey: RESOURCE_GRANTS_QUERY_KEY });
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  const revokeMutation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      revokeResourceGrant(id, { reason }),
    onSuccess: () => {
      setFeedbackError(null);
      setFeedbackSuccess(t('settings:grantRevoked'));
      setRevokingId(null);
      setRevokeReason('');
      void queryClient.invalidateQueries({ queryKey: RESOURCE_GRANTS_QUERY_KEY });
    },
    onError: (err) => {
      setFeedbackSuccess(null);
      setFeedbackError(extractErrorMessage(err));
    },
  });

  if (!canManageRoles) {
    return (
      <Alert variant="default" className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div className="space-y-1 text-xs">
          <p className="font-medium">{t('dataSources:grantsReadOnlyTitle')}</p>
          <p className="text-muted-foreground">{t('dataSources:grantsReadOnlyDescription')}</p>
        </div>
      </Alert>
    );
  }

  const availableSubjects =
    subjectType === 'role'
      ? (subjectsQuery.data?.roles ?? []).map((r) => ({
          id: r.id,
          label: `${r.name} (${r.code})`,
        }))
      : (subjectsQuery.data?.users ?? []).map((u) => ({
          id: u.id,
          label: `${u.displayName} (${u.username})`,
        }));

  const effectiveSubjectId = availableSubjects.some((item) => item.id === subjectId)
    ? subjectId
    : (availableSubjects[0]?.id ?? '');

  function handleGrantSubmit(event: FormEvent): void {
    event.preventDefault();
    setFeedbackError(null);
    setFeedbackSuccess(null);
    if (!effectiveSubjectId) {
      setFeedbackError(t('settings:grantSubjectRequired'));
      return;
    }
    createMutation.mutate({
      subjectType,
      subjectId: effectiveSubjectId,
      resourceKind: 'data_source',
      resourceId: dataSourceId,
      action,
    });
  }

  function renderGrantRow(grant: ResourceGrantItem) {
    const isActive = grant.status === 'active';
    const isRevoking = revokingId === grant.id;
    const actionLabel = translateSharedMessage(locale, `resourceAction.${grant.action}`);

    return (
      <div
        key={grant.id}
        className="flex flex-col gap-3 rounded-sm border border-border bg-card p-3 sm:flex-row sm:items-start sm:justify-between"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">
              {grant.subjectType === 'role'
                ? t('settings:grantSubjectRole')
                : t('settings:grantSubjectUser')}
            </Badge>
            <span className="text-sm font-medium text-foreground">{grant.subjectLabel}</span>
            {grant.subjectCode && (
              <span className="font-mono text-xs text-muted-foreground">{grant.subjectCode}</span>
            )}
            <Badge variant="outline" className="font-mono text-xs">
              {actionLabel} ({grant.action})
            </Badge>
            <Badge variant={isActive ? 'success' : 'secondary'}>
              {isActive ? t('settings:grantStatusActive') : t('settings:grantStatusRevoked')}
            </Badge>
          </div>
          <div className="text-xs text-muted-foreground">
            {t('settings:grantCreatedAt')}: {new Date(grant.createdAt).toLocaleString()}
            {grant.revokeReason ? ` · ${grant.revokeReason}` : ''}
          </div>
        </div>

        {isActive && (
          <div className="flex shrink-0 flex-col gap-2 sm:items-end">
            {!isRevoking ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => {
                  setRevokingId(grant.id);
                  setRevokeReason('');
                }}
              >
                {t('settings:grantRevoke')}
              </Button>
            ) : (
              <div className="flex w-full flex-col gap-2 sm:w-56">
                <Input
                  type="text"
                  value={revokeReason}
                  onChange={(e) => setRevokeReason(e.target.value)}
                  placeholder={t('settings:grantRevokeReasonPlaceholder')}
                  maxLength={500}
                />
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setRevokingId(null);
                      setRevokeReason('');
                    }}
                  >
                    {t('common:cancel')}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={revokeMutation.isPending}
                    onClick={() =>
                      revokeMutation.mutate({ id: grant.id, reason: revokeReason.trim() })
                    }
                  >
                    {t('settings:grantConfirmRevoke')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        {t('dataSources:grantsDescription', { name: dataSourceName })}
      </p>

      {feedbackError && <Alert variant="destructive">{feedbackError}</Alert>}
      {feedbackSuccess && (
        <Alert className="border-success/40 bg-success/10 text-success">{feedbackSuccess}</Alert>
      )}

      <form
        onSubmit={handleGrantSubmit}
        className="grid gap-3 rounded-sm border border-border bg-muted/20 p-3 sm:grid-cols-4 sm:items-end"
      >
        <div className="space-y-1">
          <Label htmlFor="ds-grant-subject-type">{t('settings:grantSubjectType')}</Label>
          <select
            id="ds-grant-subject-type"
            className={SELECT_CLASS_NAME}
            value={subjectType}
            onChange={(e) => setSubjectType(e.target.value as ResourceSubjectType)}
          >
            <option value="role">{t('settings:grantSubjectRole')}</option>
            <option value="user">{t('settings:grantSubjectUser')}</option>
          </select>
        </div>

        <div className="space-y-1">
          <Label htmlFor="ds-grant-subject-id">{t('settings:grantSubject')}</Label>
          <select
            id="ds-grant-subject-id"
            className={SELECT_CLASS_NAME}
            value={effectiveSubjectId}
            onChange={(e) => setSubjectId(e.target.value)}
            disabled={subjectsQuery.isLoading || availableSubjects.length === 0}
          >
            {availableSubjects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <Label htmlFor="ds-grant-action">{t('settings:grantAction')}</Label>
          <select
            id="ds-grant-action"
            className={SELECT_CLASS_NAME}
            value={action}
            onChange={(e) => setAction(e.target.value as ResourceGrantAction)}
          >
            <option value="use">{translateSharedMessage(locale, 'resourceAction.use')} (use)</option>
            <option value="manage">
              {translateSharedMessage(locale, 'resourceAction.manage')} (manage)
            </option>
          </select>
        </div>

        <Button type="submit" size="sm" disabled={createMutation.isPending}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          {t('dataSources:grantSubmit')}
        </Button>
      </form>

      <Separator />

      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-muted-foreground">
          {t('settings:grantsTotalCount', { count: grantsQuery.data?.total ?? 0 })}
        </span>
        <div className="w-36">
          <select
            aria-label={t('settings:grantFilterStatus')}
            className={SELECT_CLASS_NAME}
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value as ResourceGrantStatusFilter)}
          >
            <option value="active">{t('settings:grantStatusActive')}</option>
            <option value="revoked">{t('settings:grantStatusRevoked')}</option>
            <option value="all">{t('settings:grantFilterAll')}</option>
          </select>
        </div>
      </div>

      {grantsQuery.isLoading ? (
        <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
      ) : grantsQuery.isError ? (
        <Alert variant="destructive">{extractErrorMessage(grantsQuery.error)}</Alert>
      ) : (grantsQuery.data?.items.length ?? 0) === 0 ? (
        <p className="text-sm text-muted-foreground">{t('settings:grantsEmpty')}</p>
      ) : (
        <div className="space-y-2">{grantsQuery.data!.items.map((g) => renderGrantRow(g))}</div>
      )}
    </div>
  );
}
