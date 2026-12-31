import {
  getResourceActionsForKind,
  translateSharedMessage,
  type ResourceGrantAction,
  type ResourceGrantItem,
  type ResourceGrantStatusFilter,
  type ResourceKind,
  type ResourceSubjectType,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RefreshCw, ShieldAlert } from 'lucide-react';
import { useState, type FormEvent } from 'react';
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
  Separator,
} from '@/components/ui';
import { ApiClientError } from '@/lib/http';
import { useUiStore } from '@/stores/ui-store';
import {
  RESOURCE_GRANTS_QUERY_KEY,
  RESOURCE_GRANT_SUBJECTS_QUERY_KEY,
  createResourceGrant,
  fetchResourceGrantSubjects,
  fetchResourceGrants,
  resourceGrantsListQueryKey,
  revokeResourceGrant,
} from './resource-grants-api';

const SELECT_CLASS_NAME =
  'flex h-9 w-full rounded-sm border border-input bg-card px-3 py-1 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function ResourceGrantsManagementPage() {
  const { t } = useTranslation(['settings', 'common']);
  const locale = useUiStore((state) => state.locale);
  const queryClient = useQueryClient();

  // Filter state
  const [filterSubjectType, setFilterSubjectType] = useState<'all' | ResourceSubjectType>('all');
  const [filterResourceKind, setFilterResourceKind] = useState<'all' | ResourceKind>('all');
  const [filterStatus, setFilterStatus] = useState<ResourceGrantStatusFilter>('active');

  // Create form state
  const [subjectType, setSubjectType] = useState<ResourceSubjectType>('role');
  const [subjectId, setSubjectId] = useState('');
  const [resourceKind, setResourceKind] = useState<ResourceKind>('data_source');
  const [action, setAction] = useState<ResourceGrantAction>('use');
  const [allOfKind, setAllOfKind] = useState(true);
  const [resourceIdInput, setResourceIdInput] = useState('');

  // Inline revoke state
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');

  // Feedback banners
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);

  const listFilters = {
    ...(filterSubjectType !== 'all' ? { subjectType: filterSubjectType } : {}),
    ...(filterResourceKind !== 'all' ? { resourceKind: filterResourceKind } : {}),
    status: filterStatus,
    page: 1,
    pageSize: 50,
  };

  const subjectsQuery = useQuery({
    queryKey: RESOURCE_GRANT_SUBJECTS_QUERY_KEY,
    queryFn: ({ signal }) => fetchResourceGrantSubjects(signal),
  });

  const grantsQuery = useQuery({
    queryKey: resourceGrantsListQueryKey(listFilters),
    queryFn: ({ signal }) => fetchResourceGrants(listFilters, signal),
  });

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

  const allowedActions = getResourceActionsForKind(resourceKind);

  function handleResourceKindChange(nextKind: ResourceKind): void {
    setResourceKind(nextKind);
    if (nextKind === 'model') {
      setSubjectType('role');
      setAllOfKind(false);
    }
    const nextActions = getResourceActionsForKind(nextKind);
    if (!nextActions.includes(action)) {
      setAction(nextActions[0]!);
    }
  }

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

  function handleCreateSubmit(event: FormEvent): void {
    event.preventDefault();
    setFeedbackError(null);
    setFeedbackSuccess(null);

    if (!effectiveSubjectId) {
      setFeedbackError(t('settings:grantSubjectRequired'));
      return;
    }

    const trimmedResourceId = resourceIdInput.trim();
    if (!allOfKind && !trimmedResourceId) {
      setFeedbackError(t('settings:grantResourceIdRequired'));
      return;
    }

    createMutation.mutate({
      subjectType,
      subjectId: effectiveSubjectId,
      resourceKind,
      resourceId: allOfKind ? null : trimmedResourceId,
      action,
    });
  }

  function renderGrantRow(grant: ResourceGrantItem) {
    const isRevoking = revokingId === grant.id;
    const isActive = grant.status === 'active';
    const resourceKindLabel = translateSharedMessage(locale, `resourceKind.${grant.resourceKind}`);
    const actionLabel = translateSharedMessage(locale, `resourceAction.${grant.action}`);

    return (
      <div
        key={grant.id}
        className="flex flex-col gap-3 rounded-sm border border-border bg-card p-3 sm:flex-row sm:items-start sm:justify-between"
      >
        <div className="min-w-0 flex-1 space-y-1.5">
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
            <Badge variant={isActive ? 'success' : 'secondary'}>
              {isActive ? t('settings:grantStatusActive') : t('settings:grantStatusRevoked')}
            </Badge>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              {t('settings:grantResourceKind')}: <strong className="text-foreground">{resourceKindLabel}</strong>
            </span>
            <span>·</span>
            <span>
              {t('settings:grantScope')}:{' '}
              {grant.resourceId ? (
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                  {grant.resourceId}
                </code>
              ) : (
                <strong className="text-foreground">{t('settings:grantScopeAll')}</strong>
              )}
            </span>
            <span>·</span>
            <span>
              {t('settings:grantAction')}:{' '}
              <Badge variant="outline" className="font-mono text-xs">
                {actionLabel} ({grant.action})
              </Badge>
            </span>
          </div>

          <div className="text-xs text-muted-foreground">
            {t('settings:grantCreatedAt')}: {new Date(grant.createdAt).toLocaleString()}
            {grant.revokedAt && (
              <>
                {' · '}
                {t('settings:grantRevokedAt')}: {new Date(grant.revokedAt).toLocaleString()}
              </>
            )}
          </div>

          {grant.revokeReason && (
            <div className="text-xs text-muted-foreground">
              {t('settings:grantRevokeReasonLabel')}: <span className="text-foreground">{grant.revokeReason}</span>
            </div>
          )}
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
                  setFeedbackError(null);
                  setFeedbackSuccess(null);
                }}
              >
                {t('settings:grantRevoke')}
              </Button>
            ) : (
              <div className="flex w-full flex-col gap-2 sm:w-64">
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
                    onClick={() => {
                      revokeMutation.mutate({ id: grant.id, reason: revokeReason.trim() });
                    }}
                  >
                    {revokeMutation.isPending
                      ? t('settings:grantRevoking')
                      : t('settings:grantConfirmRevoke')}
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
    <div className="space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">{t('settings:grantsTitle')}</h2>
          <p className="text-sm text-muted-foreground">{t('settings:grantsDescription')}</p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => {
            void queryClient.invalidateQueries({ queryKey: RESOURCE_GRANTS_QUERY_KEY });
            void queryClient.invalidateQueries({ queryKey: RESOURCE_GRANT_SUBJECTS_QUERY_KEY });
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t('settings:grantsRefresh')}
        </Button>
      </div>

      <Alert variant="default" className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="text-xs">{t('settings:grantsNoBypassHint')}</span>
      </Alert>

      {feedbackError && <Alert variant="destructive">{feedbackError}</Alert>}
      {feedbackSuccess && (
        <Alert className="border-success/40 bg-success/10 text-success">{feedbackSuccess}</Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('settings:grantCreateTitle')}</CardTitle>
          <CardDescription>{t('settings:grantCreateDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleCreateSubmit} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <Label htmlFor="grant-create-subject-type">{t('settings:grantSubjectType')}</Label>
                <select
                  id="grant-create-subject-type"
                  className={SELECT_CLASS_NAME}
                  value={resourceKind === 'model' ? 'role' : subjectType}
                  disabled={resourceKind === 'model'}
                  onChange={(e) => setSubjectType(e.target.value as ResourceSubjectType)}
                >
                  <option value="role">{t('settings:grantSubjectRole')}</option>
                  {resourceKind !== 'model' && (
                    <option value="user">{t('settings:grantSubjectUser')}</option>
                  )}
                </select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="grant-create-subject-id">{t('settings:grantSubject')}</Label>
                <select
                  id="grant-create-subject-id"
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

              <div className="space-y-1.5">
                <Label htmlFor="grant-create-kind">{t('settings:grantResourceKind')}</Label>
                <select
                  id="grant-create-kind"
                  className={SELECT_CLASS_NAME}
                  value={resourceKind}
                  onChange={(e) => handleResourceKindChange(e.target.value as ResourceKind)}
                >
                  <option value="data_source">
                    {translateSharedMessage(locale, 'resourceKind.data_source')}
                  </option>
                  <option value="page">{translateSharedMessage(locale, 'resourceKind.page')}</option>
                  <option value="model">
                    {translateSharedMessage(locale, 'resourceKind.model')}
                  </option>
                </select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="grant-create-action">{t('settings:grantAction')}</Label>
                <select
                  id="grant-create-action"
                  className={SELECT_CLASS_NAME}
                  value={action}
                  onChange={(e) => setAction(e.target.value as ResourceGrantAction)}
                >
                  {allowedActions.map((act) => (
                    <option key={act} value={act}>
                      {translateSharedMessage(locale, `resourceAction.${act}`)} ({act})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              {resourceKind !== 'model' && (
                <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                  <input
                    type="checkbox"
                    className="h-4 w-4"
                    checked={allOfKind}
                    onChange={(e) => setAllOfKind(e.target.checked)}
                  />
                  <span>{t('settings:grantAllOfKind')}</span>
                </label>
              )}

              {(resourceKind === 'model' || !allOfKind) && (
                <div className="flex-1 space-y-1.5">
                  <Label htmlFor="grant-create-resource-id">{t('settings:grantResourceId')}</Label>
                  <Input
                    id="grant-create-resource-id"
                    type="text"
                    value={resourceIdInput}
                    onChange={(e) => setResourceIdInput(e.target.value)}
                    placeholder={t('settings:grantResourceIdPlaceholder')}
                    maxLength={128}
                  />
                </div>
              )}

              <Button type="submit" size="sm" disabled={createMutation.isPending}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {createMutation.isPending
                  ? t('settings:grantCreating')
                  : t('settings:grantCreateSubmit')}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle className="text-base">{t('settings:grantsListTitle')}</CardTitle>
              <CardDescription>
                {t('settings:grantsTotalCount', { count: grantsQuery.data?.total ?? 0 })}
              </CardDescription>
            </div>
          </div>

          <Separator />

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="grant-filter-subject-type">
                {t('settings:grantFilterSubjectType')}
              </Label>
              <select
                id="grant-filter-subject-type"
                className={SELECT_CLASS_NAME}
                value={filterSubjectType}
                onChange={(e) =>
                  setFilterSubjectType(e.target.value as 'all' | ResourceSubjectType)
                }
              >
                <option value="all">{t('settings:grantFilterAll')}</option>
                <option value="role">{t('settings:grantSubjectRole')}</option>
                <option value="user">{t('settings:grantSubjectUser')}</option>
              </select>
            </div>

            <div className="space-y-1">
              <Label htmlFor="grant-filter-kind">{t('settings:grantFilterResourceKind')}</Label>
              <select
                id="grant-filter-kind"
                className={SELECT_CLASS_NAME}
                value={filterResourceKind}
                onChange={(e) => setFilterResourceKind(e.target.value as 'all' | ResourceKind)}
              >
                <option value="all">{t('settings:grantFilterAll')}</option>
                <option value="data_source">
                  {translateSharedMessage(locale, 'resourceKind.data_source')}
                </option>
                <option value="page">
                  {translateSharedMessage(locale, 'resourceKind.page')}
                </option>
                <option value="model">
                  {translateSharedMessage(locale, 'resourceKind.model')}
                </option>
              </select>
            </div>

            <div className="space-y-1">
              <Label htmlFor="grant-filter-status">{t('settings:grantFilterStatus')}</Label>
              <select
                id="grant-filter-status"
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
        </CardHeader>
        <CardContent>
          {grantsQuery.isLoading ? (
            <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
          ) : grantsQuery.isError ? (
            <Alert variant="destructive">{extractErrorMessage(grantsQuery.error)}</Alert>
          ) : (grantsQuery.data?.items.length ?? 0) === 0 ? (
            <p className="text-sm text-muted-foreground">{t('settings:grantsEmpty')}</p>
          ) : (
            <div className="space-y-2.5">
              {grantsQuery.data!.items.map((grant) => renderGrantRow(grant))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
