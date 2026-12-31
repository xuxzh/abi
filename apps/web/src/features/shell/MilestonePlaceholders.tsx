import type { HealthCheckStatus } from '@abi/shared';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Separator,
} from '@/components/ui';
import { fetchHealth } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';

function StatusRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between px-3 py-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}

function PlatformHealthCard() {
  const { t } = useTranslation(['common', 'shell']);
  const authStatus = useAuthStore((state) => state.status);

  const healthQuery = useQuery({
    queryKey: ['platform', 'health'],
    queryFn: ({ signal }) => fetchHealth(signal),
    enabled: authStatus === 'authenticated',
    retry: false,
  });

  const formatStatus = (status: HealthCheckStatus): string => {
    switch (status) {
      case 'ok':
        return t('common:checkOk');
      case 'failed':
        return t('common:checkFailed');
      case 'not_configured':
        return t('common:checkNotConfigured');
      case 'placeholder':
        return t('common:checkPlaceholder');
    }
  };

  return (
    <Card className="w-full">
      <CardHeader className="pb-4">
        <CardTitle>{t('common:appName')}</CardTitle>
        <CardDescription>{t('shell:subtitle')}</CardDescription>
      </CardHeader>

      <Separator />

      <CardContent className="space-y-4 pt-4">
        {healthQuery.isPending && (
          <p className="text-sm text-muted-foreground">{t('shell:healthLoading')}</p>
        )}

        {healthQuery.isError && (
          <Alert variant="destructive">
            {t('shell:healthFailed', {
              message:
                healthQuery.error instanceof Error
                  ? healthQuery.error.message
                  : String(healthQuery.error),
            })}
          </Alert>
        )}

        {healthQuery.isSuccess && (
          <>
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">{t('shell:overallStatus')}</span>
              <Badge variant={healthQuery.data.status === 'ok' ? 'success' : 'destructive'}>
                {healthQuery.data.status === 'ok'
                  ? t('common:statusOk')
                  : t('common:statusDegraded')}
              </Badge>
            </div>

            <dl className="divide-y divide-split rounded-sm border border-border">
              <StatusRow
                label={t('shell:apiService')}
                value={formatStatus(healthQuery.data.checks.api.status)}
              />
              <StatusRow
                label={t('shell:platformDatabase')}
                value={
                  healthQuery.data.checks.database.status === 'ok'
                    ? t('common:databaseReadyVersion', {
                        version: healthQuery.data.checks.database.majorVersion ?? 'unknown',
                      })
                    : formatStatus(healthQuery.data.checks.database.status)
                }
              />
              <StatusRow
                label={t('shell:localStorage')}
                value={formatStatus(healthQuery.data.checks.storage.status)}
              />
              <StatusRow
                label={t('shell:modelConfig')}
                value={formatStatus(healthQuery.data.checks.model.status)}
              />
              <StatusRow
                label={t('shell:isolatedSandbox')}
                value={formatStatus(healthQuery.data.checks.sandbox.status)}
              />
            </dl>

            <p className="text-xs text-muted-foreground">{t('shell:foundationHint')}</p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

interface MilestoneCardProps {
  readonly titleKey: string;
  readonly badgeKey: string;
  readonly descriptionKey: string;
}

function MilestonePlaceholderCard({ titleKey, badgeKey, descriptionKey }: MilestoneCardProps) {
  const { t } = useTranslation(['shell']);
  return (
    <Card className="w-full">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>{t(titleKey)}</CardTitle>
          <Badge variant="secondary">{t(badgeKey)}</Badge>
        </div>
        <CardDescription>{t(descriptionKey)}</CardDescription>
      </CardHeader>
    </Card>
  );
}

export function WorkspacePlaceholderPage() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <MilestonePlaceholderCard
        titleKey="shell:workspaceTitle"
        badgeKey="shell:workspaceMilestoneBadge"
        descriptionKey="shell:workspaceDescription"
      />
      <PlatformHealthCard />
    </div>
  );
}

export function PagesPlaceholderPage() {
  return (
    <div className="mx-auto w-full max-w-3xl">
      <MilestonePlaceholderCard
        titleKey="shell:pagesTitle"
        badgeKey="shell:pagesMilestoneBadge"
        descriptionKey="shell:pagesDescription"
      />
    </div>
  );
}

export function DataSourcesPlaceholderPage() {
  return (
    <div className="mx-auto w-full max-w-3xl">
      <MilestonePlaceholderCard
        titleKey="shell:dataSourcesTitle"
        badgeKey="shell:dataSourcesMilestoneBadge"
        descriptionKey="shell:dataSourcesDescription"
      />
    </div>
  );
}

export function SqlWorkbenchPlaceholderPage() {
  return (
    <div className="mx-auto w-full max-w-3xl">
      <MilestonePlaceholderCard
        titleKey="shell:sqlWorkbenchTitle"
        badgeKey="shell:sqlWorkbenchMilestoneBadge"
        descriptionKey="shell:sqlWorkbenchDescription"
      />
    </div>
  );
}

export function RecentChatsPlaceholderPage() {
  return (
    <div className="mx-auto w-full max-w-3xl">
      <MilestonePlaceholderCard
        titleKey="shell:recentChatsTitle"
        badgeKey="shell:recentChatsMilestoneBadge"
        descriptionKey="shell:recentChatsDescription"
      />
    </div>
  );
}
