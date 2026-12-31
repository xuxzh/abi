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

  return {
    instanceName: name,
    defaultLocale,
    minLength: String(policy.minLength),
    requireCharClasses: String(policy.requireCharClasses),
    forbiddenUsername: policy.forbiddenUsername,
    sessionTtlHours: String(sessionTtl),
    retentionDays: String(retention),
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
