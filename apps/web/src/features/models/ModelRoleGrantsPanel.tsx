import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button } from '@/components/ui';
import {
  RESOURCE_GRANT_SUBJECTS_QUERY_KEY,
  fetchResourceGrantSubjects,
} from '@/features/resource-grants/resource-grants-api';
import {
  createModelRoleGrant,
  fetchModelGrants,
  revokeModelRoleGrant,
} from './models-api';

interface ModelRoleGrantsPanelProps {
  readonly modelId: string;
  readonly canManageGrants: boolean;
  readonly onFeedback: (feedback: { kind: 'success' | 'error'; message: string }) => void;
}

export function ModelRoleGrantsPanel({
  modelId,
  canManageGrants,
  onFeedback,
}: ModelRoleGrantsPanelProps) {
  const { t } = useTranslation(['models']);
  const queryClient = useQueryClient();
  const [selectedRoleId, setSelectedRoleId] = useState('');

  const grantsQueryKey = ['models', modelId, 'grants'] as const;

  const grantsQuery = useQuery({
    queryKey: grantsQueryKey,
    queryFn: ({ signal }) => fetchModelGrants(modelId, signal),
    enabled: canManageGrants,
  });

  const subjectsQuery = useQuery({
    queryKey: RESOURCE_GRANT_SUBJECTS_QUERY_KEY,
    queryFn: ({ signal }) => fetchResourceGrantSubjects(signal),
    enabled: canManageGrants,
  });

  const createGrantMutation = useMutation({
    mutationFn: (roleId: string) => createModelRoleGrant(modelId, roleId),
    onSuccess: async () => {
      setSelectedRoleId('');
      onFeedback({ kind: 'success', message: t('models:grantCreated') });
      await queryClient.invalidateQueries({ queryKey: grantsQueryKey });
    },
    onError: (err) => {
      onFeedback({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    },
  });

  const revokeGrantMutation = useMutation({
    mutationFn: (grantId: string) => revokeModelRoleGrant(modelId, grantId),
    onSuccess: async () => {
      onFeedback({ kind: 'success', message: t('models:grantRevoked') });
      await queryClient.invalidateQueries({ queryKey: grantsQueryKey });
    },
    onError: (err) => {
      onFeedback({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    },
  });

  if (!canManageGrants) {
    return (
      <div className="mt-2 border-t border-split pt-2 text-xs text-muted-foreground">
        {t('models:grantRequiresDualPermission')}
      </div>
    );
  }

  const activeGrants = grantsQuery.data?.items ?? [];
  const grantedRoleIds = new Set(activeGrants.map((g) => g.subjectId));
  const availableRoles = (subjectsQuery.data?.roles ?? []).filter(
    (role) => !grantedRoleIds.has(role.id),
  );
  const effectiveRoleId = availableRoles.some((r) => r.id === selectedRoleId)
    ? selectedRoleId
    : (availableRoles[0]?.id ?? '');

  return (
    <div className="mt-2 space-y-2 border-t border-split pt-2">
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="font-medium text-muted-foreground">{t('models:roleGrants')}:</span>
        {activeGrants.length === 0 ? (
          <span className="text-muted-foreground">{t('models:noRoleGrants')}</span>
        ) : (
          activeGrants.map((grant) => (
            <Badge key={grant.id} variant="outline" className="gap-1.5 pr-1">
              <span>{grant.subjectLabel}</span>
              <button
                type="button"
                className="rounded px-1 text-[11px] text-destructive hover:bg-destructive/10"
                disabled={revokeGrantMutation.isPending}
                onClick={() => revokeGrantMutation.mutate(grant.id)}
              >
                {t('models:revokeGrant')}
              </button>
            </Badge>
          ))
        )}
      </div>
      {availableRoles.length > 0 && (
        <div className="flex items-center gap-2">
          <select
            aria-label={t('models:grantRolePlaceholder')}
            className="h-8 rounded-sm border border-input bg-background px-2 text-xs"
            value={effectiveRoleId}
            onChange={(e) => setSelectedRoleId(e.target.value)}
          >
            {availableRoles.map((role) => (
              <option key={role.id} value={role.id}>
                {role.name} ({role.code})
              </option>
            ))}
          </select>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!effectiveRoleId || createGrantMutation.isPending}
            onClick={() => createGrantMutation.mutate(effectiveRoleId)}
          >
            {t('models:grantRoleButton')}
          </Button>
        </div>
      )}
    </div>
  );
}
