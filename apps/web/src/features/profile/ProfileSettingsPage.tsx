import {
  formatPasswordViolationMessage,
  validatePasswordAgainstPolicy,
  type FieldError,
  type Locale,
  type PublicSystemInfo,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { KeyRound, Laptop, RefreshCw, ShieldAlert, User as UserIcon } from 'lucide-react';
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
import {
  PUBLIC_SYSTEM_INFO_QUERY_KEY,
  fetchPublicSystemInfo,
  usePasswordPolicy,
} from '@/features/settings';
import { getActiveLocale } from '@/i18n';
import { ApiClientError } from '@/lib/http';
import { clearSessionAndCaches, useAuthStore } from '@/stores/auth-store';
import { broadcastAuthIdentityChanged, broadcastAuthLogout } from '@/stores/auth-sync';
import { useUiStore } from '@/stores/ui-store';
import {
  PROFILE_SESSIONS_QUERY_KEY,
  changeMyPassword,
  fetchMySessions,
  revokeMySession,
  updateMyProfile,
} from './profile-api';

type LocaleOptionValue = '' | Locale;

function formatTimestamp(iso: string, locale: Locale): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function extractApiError(error: unknown): { message: string; fieldErrors: FieldError[] } {
  if (error instanceof ApiClientError) {
    return {
      message: error.message,
      fieldErrors: error.errors ?? [],
    };
  }
  return {
    message: error instanceof Error ? error.message : String(error),
    fieldErrors: [],
  };
}

export function ProfileSettingsPage() {
  const { t } = useTranslation(['settings', 'auth', 'common']);
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const authStatus = useAuthStore((state) => state.status);
  const user = useAuthStore((state) => state.user);
  const activeLocale = useUiStore((state) => state.locale);
  const passwordPolicy = usePasswordPolicy();

  // Profile form state
  const [displayName, setDisplayName] = useState(user?.displayName ?? '');
  const [localeSelection, setLocaleSelection] = useState<LocaleOptionValue>(user?.locale ?? '');
  const [profileSuccess, setProfileSuccess] = useState(false);
  const [profileError, setProfileError] = useState<{
    message: string;
    fieldErrors: FieldError[];
  } | null>(null);

  // Password form state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState(false);
  const [passwordError, setPasswordError] = useState<{
    message: string;
    fieldErrors: FieldError[];
  } | null>(null);

  // Sessions status state
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);

  useEffect(() => {
    if (user) {
      setDisplayName(user.displayName);
      setLocaleSelection(user.locale ?? '');
    }
  }, [user]);

  const sessionsQuery = useQuery({
    queryKey: PROFILE_SESSIONS_QUERY_KEY,
    queryFn: ({ signal }) => fetchMySessions(signal),
    enabled: authStatus === 'authenticated',
    retry: false,
  });

  const updateProfileMutation = useMutation({
    mutationFn: updateMyProfile,
    onSuccess: async (res) => {
      setProfileError(null);
      setProfileSuccess(true);
      useAuthStore.getState().updateUser(res.user);
      if (res.user.locale === null) {
        let instanceDefaultLocale = useUiStore.getState().instanceDefaultLocale;
        try {
          const info = await queryClient.fetchQuery({
            queryKey: PUBLIC_SYSTEM_INFO_QUERY_KEY,
            queryFn: ({ signal }) => fetchPublicSystemInfo(signal),
            staleTime: 60_000,
          });
          instanceDefaultLocale = info.defaultLocale;
        } catch {
          const cached = queryClient.getQueryData<PublicSystemInfo>(PUBLIC_SYSTEM_INFO_QUERY_KEY);
          if (cached?.defaultLocale) {
            instanceDefaultLocale = cached.defaultLocale;
          }
        }
        await useUiStore.getState().resetLocaleToDefault(instanceDefaultLocale);
      } else {
        await useUiStore.getState().setLocale(res.user.locale);
      }
    },
    onError: (err) => {
      setProfileSuccess(false);
      setProfileError(extractApiError(err));
    },
  });

  const changePasswordMutation = useMutation({
    mutationFn: changeMyPassword,
    onSuccess: async (res) => {
      setPasswordError(null);
      setPasswordSuccess(true);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      useAuthStore.getState().applyAuthSession(res, queryClient);
      broadcastAuthIdentityChanged('password_change', res.user.id, res.sessionId);
      await queryClient.invalidateQueries({ queryKey: PROFILE_SESSIONS_QUERY_KEY });
    },
    onError: (err) => {
      setPasswordSuccess(false);
      setPasswordError(extractApiError(err));
    },
  });

  const revokeSessionMutation = useMutation({
    mutationFn: revokeMySession,
    onMutate: (sessionId) => {
      setRevokingSessionId(sessionId);
      setSessionError(null);
      setSessionNotice(null);
    },
    onSuccess: async (res) => {
      if (res.isCurrent) {
        clearSessionAndCaches(queryClient, {
          nextStatus: 'unauthenticated',
          expiredNotice: false,
        });
        broadcastAuthLogout();
        await navigate({ to: '/login', replace: true });
        return;
      }
      setSessionNotice(t('settings:sessionsRevoked'));
      await queryClient.invalidateQueries({ queryKey: PROFILE_SESSIONS_QUERY_KEY });
    },
    onError: (err) => {
      setSessionError(extractApiError(err).message);
    },
    onSettled: () => {
      setRevokingSessionId(null);
    },
  });

  if (authStatus !== 'authenticated' || !user) {
    return null;
  }

  function handleProfileSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setProfileSuccess(false);
    setProfileError(null);

    const locale: Locale | null = localeSelection === '' ? null : localeSelection;
    updateProfileMutation.mutate({
      displayName: displayName.trim(),
      locale,
    });
  }

  function handlePasswordSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setPasswordSuccess(false);
    setPasswordError(null);

    if (newPassword !== confirmNewPassword) {
      setPasswordError({
        message: t('auth:passwordMismatch'),
        fieldErrors: [],
      });
      return;
    }

    const violations = validatePasswordAgainstPolicy(newPassword, passwordPolicy, {
      username: user?.username,
    });
    if (violations.length > 0) {
      const currentLocale = getActiveLocale();
      setPasswordError({
        message: formatPasswordViolationMessage(currentLocale, violations[0]!),
        fieldErrors: violations.slice(1).map((v) => ({
          field: 'newPassword',
          code: v.code,
          message: formatPasswordViolationMessage(currentLocale, v),
        })),
      });
      return;
    }

    changePasswordMutation.mutate({
      currentPassword,
      newPassword,
    });
  }

  return (
    <div className="w-full max-w-3xl space-y-6">
      {/* 1. Profile & Language Preference */}
      <Card>
        <CardHeader className="pb-4">
          <div className="flex items-center gap-2">
            <UserIcon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle>{t('settings:profileCardTitle')}</CardTitle>
          </div>
          <CardDescription>{t('settings:profileCardDescription')}</CardDescription>
        </CardHeader>

        <Separator />

        <CardContent className="pt-4">
          <form className="space-y-4" onSubmit={handleProfileSubmit}>
            {profileError && (
              <Alert variant="destructive">
                <p>{profileError.message}</p>
                {profileError.fieldErrors.length > 0 && (
                  <ul className="mt-1 list-disc pl-4 text-xs">
                    {profileError.fieldErrors.map((err, idx) => (
                      <li key={`${err.field}-${idx}`}>{err.message}</li>
                    ))}
                  </ul>
                )}
              </Alert>
            )}

            {profileSuccess && (
              <Alert>
                <p>{t('settings:profileSaved')}</p>
              </Alert>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="profile-username">{t('auth:username')}</Label>
                <Input id="profile-username" value={user.username} disabled readOnly />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="profile-display-name">{t('auth:displayName')}</Label>
                <Input
                  id="profile-display-name"
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="profile-locale">{t('settings:profileLocaleLabel')}</Label>
              <select
                id="profile-locale"
                value={localeSelection}
                onChange={(e) => setLocaleSelection(e.target.value as LocaleOptionValue)}
                className="flex h-9 w-full rounded-sm border border-input bg-background px-3 py-1 text-sm text-foreground shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              >
                <option value="">{t('settings:profileLocaleFollowDefault')}</option>
                <option value="zh-CN">{t('common:languageZh')}</option>
                <option value="en">{t('common:languageEn')}</option>
              </select>
            </div>

            <div className="flex justify-end">
              <Button type="submit" disabled={updateProfileMutation.isPending}>
                {updateProfileMutation.isPending
                  ? t('settings:profileSaving')
                  : t('settings:profileSave')}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* 2. Change Password */}
      <Card>
        <CardHeader className="pb-4">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle>{t('settings:passwordCardTitle')}</CardTitle>
          </div>
          <CardDescription>{t('settings:passwordCardDescription')}</CardDescription>
        </CardHeader>

        <Separator />

        <CardContent className="pt-4">
          <form className="space-y-4" onSubmit={handlePasswordSubmit}>
            {passwordError && (
              <Alert variant="destructive">
                <p>{passwordError.message}</p>
                {passwordError.fieldErrors.length > 0 && (
                  <ul className="mt-1 list-disc pl-4 text-xs">
                    {passwordError.fieldErrors.map((err, idx) => (
                      <li key={`${err.field}-${idx}`}>{err.message}</li>
                    ))}
                  </ul>
                )}
              </Alert>
            )}

            {passwordSuccess && (
              <Alert>
                <p>{t('settings:passwordChanged')}</p>
              </Alert>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="password-current">{t('settings:currentPasswordLabel')}</Label>
              <Input
                id="password-current"
                type="password"
                autoComplete="current-password"
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="password-new">{t('settings:newPasswordLabel')}</Label>
                <Input
                  id="password-new"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="password-confirm">{t('settings:confirmNewPasswordLabel')}</Label>
                <Input
                  id="password-confirm"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                />
              </div>
            </div>

            <div className="flex justify-end">
              <Button type="submit" disabled={changePasswordMutation.isPending}>
                {changePasswordMutation.isPending
                  ? t('settings:passwordSubmitting')
                  : t('settings:passwordSubmit')}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* 3. Active Multi-Device Sessions */}
      <Card>
        <CardHeader className="pb-4">
          <div className="flex items-center justify-between gap-2">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Laptop className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                <CardTitle>{t('settings:sessionsCardTitle')}</CardTitle>
              </div>
              <CardDescription>{t('settings:sessionsCardDescription')}</CardDescription>
            </div>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={sessionsQuery.isFetching}
              onClick={() => {
                void sessionsQuery.refetch();
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {t('settings:sessionsRefresh')}
            </Button>
          </div>
        </CardHeader>

        <Separator />

        <CardContent className="space-y-3 pt-4">
          {sessionError && (
            <Alert variant="destructive">
              <p>{sessionError}</p>
            </Alert>
          )}

          {sessionNotice && (
            <Alert>
              <p>{sessionNotice}</p>
            </Alert>
          )}

          {sessionsQuery.isPending && (
            <p className="text-sm text-muted-foreground">{t('settings:sessionsLoading')}</p>
          )}

          {sessionsQuery.isError && (
            <Alert variant="destructive">
              <p>{extractApiError(sessionsQuery.error).message}</p>
            </Alert>
          )}

          {sessionsQuery.isSuccess && sessionsQuery.data.sessions.length === 0 && (
            <p className="text-sm text-muted-foreground">{t('settings:sessionsEmpty')}</p>
          )}

          {sessionsQuery.isSuccess && sessionsQuery.data.sessions.length > 0 && (
            <ul className="divide-y divide-split rounded-sm border border-border">
              {sessionsQuery.data.sessions.map((session) => {
                const isRevoking = revokingSessionId === session.id;
                return (
                  <li
                    key={session.id}
                    data-testid={`session-row-${session.id}`}
                    className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium">
                          {session.userAgent || t('settings:sessionsUnknownDevice')}
                        </span>
                        {session.isCurrent && (
                          <Badge variant="success">{t('settings:sessionsCurrentBadge')}</Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <span>
                          {t('settings:sessionsIpLabel')}:{' '}
                          {session.ipAddress || t('settings:sessionsUnknownIp')}
                        </span>
                        <span>
                          {t('settings:sessionsCreatedAt')}:{' '}
                          {formatTimestamp(session.createdAt, activeLocale)}
                        </span>
                        <span>
                          {t('settings:sessionsLastUsedAt')}:{' '}
                          {formatTimestamp(session.lastUsedAt, activeLocale)}
                        </span>
                        <span>
                          {t('settings:sessionsExpiresAt')}:{' '}
                          {formatTimestamp(session.expiresAt, activeLocale)}
                        </span>
                      </div>
                    </div>

                    <div className="shrink-0">
                      <Button
                        type="button"
                        variant={session.isCurrent ? 'destructive' : 'secondary'}
                        size="sm"
                        disabled={isRevoking || revokeSessionMutation.isPending}
                        onClick={() => {
                          revokeSessionMutation.mutate(session.id);
                        }}
                      >
                        <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                        {isRevoking ? t('settings:sessionsRevoking') : t('settings:sessionsRevoke')}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
