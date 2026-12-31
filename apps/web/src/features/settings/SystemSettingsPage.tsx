import {
  DEFAULT_SYSTEM_SETTINGS,
  type Locale,
  type PasswordPolicy,
  type SystemSettingItem,
  type SystemSettingsResponse,
  type UpdateSystemSettingItem,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Save } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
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
import { ApiClientError, StaleSessionError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';
import {
  PUBLIC_SYSTEM_INFO_QUERY_KEY,
  SYSTEM_SETTINGS_QUERY_KEY,
  applyInstanceTitle,
  fetchSystemSettings,
  updateSystemSettings,
} from './system-settings-api';

interface FormDraft {
  instanceName: string;
  defaultLocale: Locale;
  minLength: string;
  requireCharClasses: string;
  forbiddenUsername: boolean;
  sessionTtlHours: string;
  retentionDays: string;
  explorationMaxModelRows: string;
  explorationMaxModelBytes: string;
  explorationMaxModelCellChars: string;
  explorationResultRetentionDays: string;
  explorationExportMaxRows: string;
  explorationExportMaxBytes: string;
  explorationExportRateLimit: string;
  agentMaxModelCallsPerTask: string;
  agentMaxToolCallsPerTask: string;
}

function getSetting<K extends SystemSettingItem['key']>(
  items: SystemSettingItem[],
  key: K,
): Extract<SystemSettingItem, { key: K }> | undefined {
  return items.find((item): item is Extract<SystemSettingItem, { key: K }> => item.key === key);
}

function responseToDraft(data: SystemSettingsResponse): FormDraft {
  const name = getSetting(data.items, 'instance.name')?.value ?? DEFAULT_SYSTEM_SETTINGS['instance.name'];
  const defaultLocale =
    getSetting(data.items, 'instance.defaultLocale')?.value ??
    DEFAULT_SYSTEM_SETTINGS['instance.defaultLocale'];
  const policy =
    getSetting(data.items, 'security.passwordPolicy')?.value ??
    DEFAULT_SYSTEM_SETTINGS['security.passwordPolicy'];
  const sessionTtl =
    getSetting(data.items, 'security.sessionTtlHours')?.value ??
    DEFAULT_SYSTEM_SETTINGS['security.sessionTtlHours'];
  const retention =
    getSetting(data.items, 'audit.retentionDays')?.value ??
    DEFAULT_SYSTEM_SETTINGS['audit.retentionDays'];
  const explorationMaxModelRows =
    getSetting(data.items, 'exploration.maxModelRows')?.value ??
    DEFAULT_SYSTEM_SETTINGS['exploration.maxModelRows'];
  const explorationMaxModelBytes =
    getSetting(data.items, 'exploration.maxModelBytes')?.value ??
    DEFAULT_SYSTEM_SETTINGS['exploration.maxModelBytes'];
  const explorationMaxModelCellChars =
    getSetting(data.items, 'exploration.maxModelCellChars')?.value ??
    DEFAULT_SYSTEM_SETTINGS['exploration.maxModelCellChars'];
  const explorationResultRetentionDays =
    getSetting(data.items, 'explorationResult.retentionDays')?.value ??
    DEFAULT_SYSTEM_SETTINGS['explorationResult.retentionDays'];
  const explorationExportMaxRows =
    getSetting(data.items, 'exploration.exportMaxRows')?.value ??
    DEFAULT_SYSTEM_SETTINGS['exploration.exportMaxRows'];
  const explorationExportMaxBytes =
    getSetting(data.items, 'exploration.exportMaxBytes')?.value ??
    DEFAULT_SYSTEM_SETTINGS['exploration.exportMaxBytes'];
  const explorationExportRateLimit =
    getSetting(data.items, 'exploration.exportRateLimitPerUserPerMinute')?.value ??
    DEFAULT_SYSTEM_SETTINGS['exploration.exportRateLimitPerUserPerMinute'];
  const agentMaxModelCallsPerTask =
    getSetting(data.items, 'agent.maxModelCallsPerTask')?.value ??
    DEFAULT_SYSTEM_SETTINGS['agent.maxModelCallsPerTask'];
  const agentMaxToolCallsPerTask =
    getSetting(data.items, 'agent.maxToolCallsPerTask')?.value ??
    DEFAULT_SYSTEM_SETTINGS['agent.maxToolCallsPerTask'];

  return {
    instanceName: name,
    defaultLocale,
    minLength: String(policy.minLength),
    requireCharClasses: String(policy.requireCharClasses),
    forbiddenUsername: policy.forbiddenUsername,
    sessionTtlHours: String(sessionTtl),
    retentionDays: String(retention),
    explorationMaxModelRows: String(explorationMaxModelRows),
    explorationMaxModelBytes: String(explorationMaxModelBytes),
    explorationMaxModelCellChars: String(explorationMaxModelCellChars),
    explorationResultRetentionDays: String(explorationResultRetentionDays),
    explorationExportMaxRows: String(explorationExportMaxRows),
    explorationExportMaxBytes: String(explorationExportMaxBytes),
    explorationExportRateLimit: String(explorationExportRateLimit),
    agentMaxModelCallsPerTask: String(agentMaxModelCallsPerTask),
    agentMaxToolCallsPerTask: String(agentMaxToolCallsPerTask),
  };
}

function formatDateTime(value: string, locale: string): string {
  try {
    return new Date(value).toLocaleString(locale);
  } catch {
    return value;
  }
}

function buildChangedItems(
  loaded: SystemSettingsResponse,
  draft: FormDraft,
): UpdateSystemSettingItem[] {
  const changes: UpdateSystemSettingItem[] = [];

  const nameRow = getSetting(loaded.items, 'instance.name');
  const trimmedName = draft.instanceName.trim();
  if (nameRow && trimmedName !== nameRow.value) {
    changes.push({ key: 'instance.name', value: trimmedName, version: nameRow.version });
  }

  const localeRow = getSetting(loaded.items, 'instance.defaultLocale');
  if (localeRow && draft.defaultLocale !== localeRow.value) {
    changes.push({
      key: 'instance.defaultLocale',
      value: draft.defaultLocale,
      version: localeRow.version,
    });
  }

  const policyRow = getSetting(loaded.items, 'security.passwordPolicy');
  const nextPolicy: PasswordPolicy = {
    minLength: Number.parseInt(draft.minLength, 10),
    requireCharClasses: Number.parseInt(draft.requireCharClasses, 10),
    forbiddenUsername: draft.forbiddenUsername,
  };
  if (
    policyRow &&
    (nextPolicy.minLength !== policyRow.value.minLength ||
      nextPolicy.requireCharClasses !== policyRow.value.requireCharClasses ||
      nextPolicy.forbiddenUsername !== policyRow.value.forbiddenUsername)
  ) {
    changes.push({
      key: 'security.passwordPolicy',
      value: nextPolicy,
      version: policyRow.version,
    });
  }

  const ttlRow = getSetting(loaded.items, 'security.sessionTtlHours');
  const nextTtl = Number.parseInt(draft.sessionTtlHours, 10);
  if (ttlRow && nextTtl !== ttlRow.value) {
    changes.push({
      key: 'security.sessionTtlHours',
      value: nextTtl,
      version: ttlRow.version,
    });
  }

  const retentionRow = getSetting(loaded.items, 'audit.retentionDays');
  const nextRetention = Number.parseInt(draft.retentionDays, 10);
  if (retentionRow && nextRetention !== retentionRow.value) {
    changes.push({
      key: 'audit.retentionDays',
      value: nextRetention,
      version: retentionRow.version,
    });
  }

  const numericMappings: Array<{
    key:
      | 'exploration.maxModelRows'
      | 'exploration.maxModelBytes'
      | 'exploration.maxModelCellChars'
      | 'explorationResult.retentionDays'
      | 'exploration.exportMaxRows'
      | 'exploration.exportMaxBytes'
      | 'exploration.exportRateLimitPerUserPerMinute'
      | 'agent.maxModelCallsPerTask'
      | 'agent.maxToolCallsPerTask';
    raw: string;
  }> = [
    { key: 'exploration.maxModelRows', raw: draft.explorationMaxModelRows },
    { key: 'exploration.maxModelBytes', raw: draft.explorationMaxModelBytes },
    { key: 'exploration.maxModelCellChars', raw: draft.explorationMaxModelCellChars },
    { key: 'explorationResult.retentionDays', raw: draft.explorationResultRetentionDays },
    { key: 'exploration.exportMaxRows', raw: draft.explorationExportMaxRows },
    { key: 'exploration.exportMaxBytes', raw: draft.explorationExportMaxBytes },
    {
      key: 'exploration.exportRateLimitPerUserPerMinute',
      raw: draft.explorationExportRateLimit,
    },
    { key: 'agent.maxModelCallsPerTask', raw: draft.agentMaxModelCallsPerTask },
    { key: 'agent.maxToolCallsPerTask', raw: draft.agentMaxToolCallsPerTask },
  ];

  for (const mapping of numericMappings) {
    const row = getSetting(loaded.items, mapping.key);
    const parsed = Number.parseInt(mapping.raw, 10);
    if (row && parsed !== row.value) {
      changes.push({
        key: mapping.key,
        value: parsed,
        version: row.version,
      });
    }
  }

  return changes;
}

export function SystemSettingsPage() {
  const { t, i18n } = useTranslation(['settings', 'common']);
  const queryClient = useQueryClient();
  const canWrite = useAuthStore((state) =>
    Boolean(state.user?.permissions.includes('system.settings.write')),
  );
  const userLocale = useAuthStore((state) => state.user?.locale ?? null);
  const resetLocaleToDefault = useUiStore((state) => state.resetLocaleToDefault);

  const [draft, setDraft] = useState<FormDraft | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error' | 'conflict' | 'info';
    message: string;
  } | null>(null);

  const settingsQuery = useQuery({
    queryKey: SYSTEM_SETTINGS_QUERY_KEY,
    queryFn: ({ signal }) => fetchSystemSettings(signal),
    retry: false,
  });

  useEffect(() => {
    if (settingsQuery.data) {
      setDraft(responseToDraft(settingsQuery.data));
    }
  }, [settingsQuery.data]);

  const saveMutation = useMutation({
    mutationFn: (items: UpdateSystemSettingItem[]) => updateSystemSettings(items),
    onSuccess: (updated) => {
      queryClient.setQueryData(SYSTEM_SETTINGS_QUERY_KEY, updated);
      setDraft(responseToDraft(updated));

      const nameRow = getSetting(updated.items, 'instance.name');
      const localeRow = getSetting(updated.items, 'instance.defaultLocale');
      const policyRow = getSetting(updated.items, 'security.passwordPolicy');
      if (nameRow) {
        applyInstanceTitle(nameRow.value);
      }
      if (nameRow && localeRow) {
        queryClient.setQueryData(PUBLIC_SYSTEM_INFO_QUERY_KEY, {
          instanceName: nameRow.value,
          defaultLocale: localeRow.value,
          passwordPolicy: policyRow?.value ?? DEFAULT_SYSTEM_SETTINGS['security.passwordPolicy'],
        });
        useUiStore.getState().setInstanceDefaultLocale(localeRow.value);
        if (!userLocale) {
          void resetLocaleToDefault(localeRow.value);
        }
      }
      setFeedback({ type: 'success', message: t('settings:systemSaved') });
    },
    onError: (error) => {
      if (error instanceof StaleSessionError) return;
      if (error instanceof ApiClientError && error.errorCode === 'CONFLICT') {
        setFeedback({ type: 'conflict', message: t('settings:systemConflict') });
        return;
      }
      setFeedback({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    },
  });

  async function handleReloadLatest(): Promise<void> {
    setFeedback(null);
    const result = await settingsQuery.refetch();
    if (result.data) {
      setDraft(responseToDraft(result.data));
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!canWrite || !settingsQuery.data || !draft) return;

    const changed = buildChangedItems(settingsQuery.data, draft);
    if (changed.length === 0) {
      setFeedback({ type: 'info', message: t('settings:systemNoChanges') });
      return;
    }

    setFeedback(null);
    saveMutation.mutate(changed);
  }

  if (settingsQuery.isLoading || (!draft && !settingsQuery.isError)) {
    return (
      <Card>
        <CardContent className="py-8">
          <p className="text-sm text-muted-foreground">{t('settings:systemLoading')}</p>
        </CardContent>
      </Card>
    );
  }

  if (settingsQuery.isError || !settingsQuery.data || !draft) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{t('settings:systemTitle')}</CardTitle>
          <CardDescription>{t('settings:systemDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Alert variant="destructive">
            {t('settings:systemLoadFailed', {
              message:
                settingsQuery.error instanceof Error
                  ? settingsQuery.error.message
                  : String(settingsQuery.error),
            })}
          </Alert>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              void handleReloadLatest();
            }}
          >
            {t('common:retry')}
          </Button>
        </CardContent>
      </Card>
    );
  }

  const nameRow = getSetting(settingsQuery.data.items, 'instance.name');
  const localeRow = getSetting(settingsQuery.data.items, 'instance.defaultLocale');
  const policyRow = getSetting(settingsQuery.data.items, 'security.passwordPolicy');
  const ttlRow = getSetting(settingsQuery.data.items, 'security.sessionTtlHours');
  const retentionRow = getSetting(settingsQuery.data.items, 'audit.retentionDays');
  const maxModelRowsRow = getSetting(settingsQuery.data.items, 'exploration.maxModelRows');
  const maxModelBytesRow = getSetting(settingsQuery.data.items, 'exploration.maxModelBytes');
  const maxModelCellCharsRow = getSetting(
    settingsQuery.data.items,
    'exploration.maxModelCellChars',
  );
  const explorationRetentionRow = getSetting(
    settingsQuery.data.items,
    'explorationResult.retentionDays',
  );
  const exportMaxRowsRow = getSetting(settingsQuery.data.items, 'exploration.exportMaxRows');
  const exportMaxBytesRow = getSetting(settingsQuery.data.items, 'exploration.exportMaxBytes');
  const exportRateLimitRow = getSetting(
    settingsQuery.data.items,
    'exploration.exportRateLimitPerUserPerMinute',
  );
  const maxModelCallsRow = getSetting(settingsQuery.data.items, 'agent.maxModelCallsPerTask');
  const maxToolCallsRow = getSetting(settingsQuery.data.items, 'agent.maxToolCallsPerTask');
  const hasExplorationSettings = Boolean(
    maxModelRowsRow ||
      maxModelBytesRow ||
      maxModelCellCharsRow ||
      explorationRetentionRow ||
      exportMaxRowsRow ||
      exportMaxBytesRow ||
      exportRateLimitRow ||
      maxModelCallsRow ||
      maxToolCallsRow,
  );

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1">
          <CardTitle>{t('settings:systemTitle')}</CardTitle>
          <CardDescription>{t('settings:systemDescription')}</CardDescription>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => {
            void handleReloadLatest();
          }}
          disabled={settingsQuery.isFetching}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t('settings:systemReloadLatest')}
        </Button>
      </CardHeader>

      <CardContent>
        <form className="space-y-6" onSubmit={handleSubmit}>
          {!canWrite && <Alert>{t('settings:systemReadOnlyNotice')}</Alert>}

          {feedback && (
            <Alert
              variant={
                feedback.type === 'error' || feedback.type === 'conflict'
                  ? 'destructive'
                  : 'default'
              }
              className="flex flex-wrap items-center justify-between gap-3"
            >
              <span>{feedback.message}</span>
              {feedback.type === 'conflict' && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void handleReloadLatest();
                  }}
                >
                  {t('settings:systemReloadLatest')}
                </Button>
              )}
            </Alert>
          )}

          {/* Instance & Locale */}
          <section className="space-y-4">
            <h3 className="text-sm font-semibold">{t('settings:systemInstanceSection')}</h3>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="sys-instance-name">{t('settings:systemInstanceNameLabel')}</Label>
                  {nameRow && (
                    <Badge variant="outline">
                      {t('settings:systemVersionLabel', { version: nameRow.version })}
                    </Badge>
                  )}
                </div>
                <Input
                  id="sys-instance-name"
                  value={draft.instanceName}
                  disabled={!canWrite || saveMutation.isPending}
                  onChange={(e) => setDraft({ ...draft, instanceName: e.target.value })}
                  maxLength={128}
                  required
                />
                {nameRow && (
                  <p className="text-xs text-muted-foreground">
                    {t('settings:systemUpdatedAt', {
                      time: formatDateTime(nameRow.updatedAt, i18n.language),
                    })}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="sys-default-locale">
                    {t('settings:systemDefaultLocaleLabel')}
                  </Label>
                  {localeRow && (
                    <Badge variant="outline">
                      {t('settings:systemVersionLabel', { version: localeRow.version })}
                    </Badge>
                  )}
                </div>
                <select
                  id="sys-default-locale"
                  value={draft.defaultLocale}
                  disabled={!canWrite || saveMutation.isPending}
                  onChange={(e) =>
                    setDraft({ ...draft, defaultLocale: e.target.value as Locale })
                  }
                  className="flex h-9 w-full rounded-[var(--radius)] border border-input bg-background px-3 py-1 text-sm shadow-xs disabled:opacity-50"
                >
                  <option value="zh-CN">{t('common:languageZh')}</option>
                  <option value="en">{t('common:languageEn')}</option>
                </select>
                <p className="text-xs text-muted-foreground">
                  {t('settings:systemDefaultLocaleHint')}
                </p>
              </div>
            </div>
          </section>

          <Separator />

          {/* Security Policy */}
          <section className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{t('settings:systemSecuritySection')}</h3>
              {policyRow && (
                <Badge variant="outline">
                  {t('settings:systemVersionLabel', { version: policyRow.version })}
                </Badge>
              )}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="sys-min-length">{t('settings:systemMinLengthLabel')}</Label>
                <Input
                  id="sys-min-length"
                  type="number"
                  min={8}
                  max={64}
                  value={draft.minLength}
                  disabled={!canWrite || saveMutation.isPending}
                  onChange={(e) => setDraft({ ...draft, minLength: e.target.value })}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="sys-char-classes">{t('settings:systemCharClassesLabel')}</Label>
                <Input
                  id="sys-char-classes"
                  type="number"
                  min={0}
                  max={4}
                  value={draft.requireCharClasses}
                  disabled={!canWrite || saveMutation.isPending}
                  onChange={(e) => setDraft({ ...draft, requireCharClasses: e.target.value })}
                  required
                />
                <p className="text-xs text-muted-foreground">
                  {t('settings:systemCharClassesHint')}
                </p>
              </div>

              <div className="flex items-center gap-2 sm:col-span-2">
                <input
                  id="sys-forbidden-username"
                  type="checkbox"
                  checked={draft.forbiddenUsername}
                  disabled={!canWrite || saveMutation.isPending}
                  onChange={(e) =>
                    setDraft({ ...draft, forbiddenUsername: e.target.checked })
                  }
                  className="h-4 w-4 accent-primary"
                />
                <Label htmlFor="sys-forbidden-username" className="font-normal">
                  {t('settings:systemForbiddenUsernameLabel')}
                </Label>
              </div>

              <div className="space-y-1.5 sm:col-span-2">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="sys-session-ttl">{t('settings:systemSessionTtlLabel')}</Label>
                  {ttlRow && (
                    <Badge variant="outline">
                      {t('settings:systemVersionLabel', { version: ttlRow.version })}
                    </Badge>
                  )}
                </div>
                <Input
                  id="sys-session-ttl"
                  type="number"
                  min={1}
                  max={720}
                  value={draft.sessionTtlHours}
                  disabled={!canWrite || saveMutation.isPending}
                  onChange={(e) => setDraft({ ...draft, sessionTtlHours: e.target.value })}
                  required
                />
                <p className="text-xs text-muted-foreground">
                  {t('settings:systemSessionTtlHint')}
                </p>
              </div>
            </div>
          </section>

          <Separator />

          {/* Audit Retention */}
          <section className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{t('settings:systemAuditSection')}</h3>
              {retentionRow && (
                <Badge variant="outline">
                  {t('settings:systemVersionLabel', { version: retentionRow.version })}
                </Badge>
              )}
            </div>

            <div className="space-y-1.5 max-w-sm">
              <Label htmlFor="sys-retention-days">{t('settings:systemRetentionDaysLabel')}</Label>
              <Input
                id="sys-retention-days"
                type="number"
                min={7}
                max={365}
                value={draft.retentionDays}
                disabled={!canWrite || saveMutation.isPending}
                onChange={(e) => setDraft({ ...draft, retentionDays: e.target.value })}
                required
              />
              <p className="text-xs text-muted-foreground">
                {t('settings:systemRetentionDaysHint')}
              </p>
            </div>
          </section>

          {hasExplorationSettings && (
            <>
              <Separator />

              {/* Exploration & Egress Policy */}
              <section className="space-y-4">
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold">
                    {t('settings:systemExplorationSection')}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {t('settings:systemExplorationHint')}
                  </p>
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  {maxModelRowsRow && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="sys-exp-max-model-rows">
                          {t('settings:systemMaxModelRowsLabel')}
                        </Label>
                        <Badge variant="outline">
                          {t('settings:systemVersionLabel', { version: maxModelRowsRow.version })}
                        </Badge>
                      </div>
                      <Input
                        id="sys-exp-max-model-rows"
                        type="number"
                        min={1}
                        max={500}
                        value={draft.explorationMaxModelRows}
                        disabled={!canWrite || saveMutation.isPending}
                        onChange={(e) =>
                          setDraft({ ...draft, explorationMaxModelRows: e.target.value })
                        }
                        required
                      />
                    </div>
                  )}

                  {maxModelBytesRow && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="sys-exp-max-model-bytes">
                          {t('settings:systemMaxModelBytesLabel')}
                        </Label>
                        <Badge variant="outline">
                          {t('settings:systemVersionLabel', { version: maxModelBytesRow.version })}
                        </Badge>
                      </div>
                      <Input
                        id="sys-exp-max-model-bytes"
                        type="number"
                        min={1024}
                        max={65536}
                        value={draft.explorationMaxModelBytes}
                        disabled={!canWrite || saveMutation.isPending}
                        onChange={(e) =>
                          setDraft({ ...draft, explorationMaxModelBytes: e.target.value })
                        }
                        required
                      />
                    </div>
                  )}

                  {maxModelCellCharsRow && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="sys-exp-max-cell-chars">
                          {t('settings:systemMaxModelCellCharsLabel')}
                        </Label>
                        <Badge variant="outline">
                          {t('settings:systemVersionLabel', {
                            version: maxModelCellCharsRow.version,
                          })}
                        </Badge>
                      </div>
                      <Input
                        id="sys-exp-max-cell-chars"
                        type="number"
                        min={16}
                        max={4096}
                        value={draft.explorationMaxModelCellChars}
                        disabled={!canWrite || saveMutation.isPending}
                        onChange={(e) =>
                          setDraft({ ...draft, explorationMaxModelCellChars: e.target.value })
                        }
                        required
                      />
                    </div>
                  )}

                  {explorationRetentionRow && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="sys-exp-retention-days">
                          {t('settings:systemExplorationRetentionDaysLabel')}
                        </Label>
                        <Badge variant="outline">
                          {t('settings:systemVersionLabel', {
                            version: explorationRetentionRow.version,
                          })}
                        </Badge>
                      </div>
                      <Input
                        id="sys-exp-retention-days"
                        type="number"
                        min={1}
                        max={90}
                        value={draft.explorationResultRetentionDays}
                        disabled={!canWrite || saveMutation.isPending}
                        onChange={(e) =>
                          setDraft({ ...draft, explorationResultRetentionDays: e.target.value })
                        }
                        required
                      />
                    </div>
                  )}

                  {exportMaxRowsRow && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="sys-exp-export-max-rows">
                          {t('settings:systemExportMaxRowsLabel')}
                        </Label>
                        <Badge variant="outline">
                          {t('settings:systemVersionLabel', { version: exportMaxRowsRow.version })}
                        </Badge>
                      </div>
                      <Input
                        id="sys-exp-export-max-rows"
                        type="number"
                        min={100}
                        max={10000}
                        value={draft.explorationExportMaxRows}
                        disabled={!canWrite || saveMutation.isPending}
                        onChange={(e) =>
                          setDraft({ ...draft, explorationExportMaxRows: e.target.value })
                        }
                        required
                      />
                    </div>
                  )}

                  {exportMaxBytesRow && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="sys-exp-export-max-bytes">
                          {t('settings:systemExportMaxBytesLabel')}
                        </Label>
                        <Badge variant="outline">
                          {t('settings:systemVersionLabel', {
                            version: exportMaxBytesRow.version,
                          })}
                        </Badge>
                      </div>
                      <Input
                        id="sys-exp-export-max-bytes"
                        type="number"
                        min={65536}
                        max={52428800}
                        value={draft.explorationExportMaxBytes}
                        disabled={!canWrite || saveMutation.isPending}
                        onChange={(e) =>
                          setDraft({ ...draft, explorationExportMaxBytes: e.target.value })
                        }
                        required
                      />
                    </div>
                  )}

                  {exportRateLimitRow && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="sys-exp-export-rate-limit">
                          {t('settings:systemExportRateLimitLabel')}
                        </Label>
                        <Badge variant="outline">
                          {t('settings:systemVersionLabel', {
                            version: exportRateLimitRow.version,
                          })}
                        </Badge>
                      </div>
                      <Input
                        id="sys-exp-export-rate-limit"
                        type="number"
                        min={1}
                        max={60}
                        value={draft.explorationExportRateLimit}
                        disabled={!canWrite || saveMutation.isPending}
                        onChange={(e) =>
                          setDraft({ ...draft, explorationExportRateLimit: e.target.value })
                        }
                        required
                      />
                    </div>
                  )}

                  {maxModelCallsRow && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="sys-agent-max-model-calls">
                          {t('settings:systemMaxModelCallsLabel')}
                        </Label>
                        <Badge variant="outline">
                          {t('settings:systemVersionLabel', { version: maxModelCallsRow.version })}
                        </Badge>
                      </div>
                      <Input
                        id="sys-agent-max-model-calls"
                        type="number"
                        min={1}
                        max={20}
                        value={draft.agentMaxModelCallsPerTask}
                        disabled={!canWrite || saveMutation.isPending}
                        onChange={(e) =>
                          setDraft({ ...draft, agentMaxModelCallsPerTask: e.target.value })
                        }
                        required
                      />
                    </div>
                  )}

                  {maxToolCallsRow && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="sys-agent-max-tool-calls">
                          {t('settings:systemMaxToolCallsLabel')}
                        </Label>
                        <Badge variant="outline">
                          {t('settings:systemVersionLabel', { version: maxToolCallsRow.version })}
                        </Badge>
                      </div>
                      <Input
                        id="sys-agent-max-tool-calls"
                        type="number"
                        min={0}
                        max={50}
                        value={draft.agentMaxToolCallsPerTask}
                        disabled={!canWrite || saveMutation.isPending}
                        onChange={(e) =>
                          setDraft({ ...draft, agentMaxToolCallsPerTask: e.target.value })
                        }
                        required
                      />
                    </div>
                  )}
                </div>
              </section>
            </>
          )}

          {canWrite && (
            <div className="flex justify-end pt-2">
              <Button type="submit" disabled={saveMutation.isPending}>
                <Save className="h-4 w-4" aria-hidden="true" />
                {saveMutation.isPending ? t('settings:systemSaving') : t('settings:systemSave')}
              </Button>
            </div>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
