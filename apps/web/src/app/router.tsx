import type { HealthCheckStatus } from '@abi/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Link,
  Outlet,
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useNavigate,
  useRouterState,
} from '@tanstack/react-router';
import { Globe, LogOut, Moon, Sun } from 'lucide-react';
import { useEffect } from 'react';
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
  Separator,
} from '@/components/ui';
import { LoginPage } from '@/features/auth/LoginPage';
import { SetupPage } from '@/features/auth/SetupPage';
import { initializeAuthSession, performLogout } from '@/features/auth/auth-api';
import { ProfileSettingsPage } from '@/features/profile';
import { configureHttpAuthHandlers, fetchHealth } from '@/lib/http';
import { clearSessionAndCaches, useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';
import { useTheme } from './theme-provider';

function ShellLayout() {
  const { t } = useTranslation(['common', 'shell', 'auth']);
  const { resolvedTheme, setTheme } = useTheme();
  const locale = useUiStore((state) => state.locale);
  const setLocale = useUiStore((state) => state.setLocale);
  const authStatus = useAuthStore((state) => state.status);
  const authUser = useAuthStore((state) => state.user);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  useEffect(() => {
    configureHttpAuthHandlers({
      queryClient,
      onSessionExpired: () => {
        clearSessionAndCaches(queryClient, {
          nextStatus: 'unauthenticated',
          expiredNotice: true,
        });
      },
    });
    if (useAuthStore.getState().status === 'booting') {
      void initializeAuthSession(queryClient);
    }
  }, [queryClient]);

  useEffect(() => {
    if (authStatus === 'booting') {
      return;
    }
    if (authStatus === 'needs_setup' && pathname !== '/setup') {
      void navigate({ to: '/setup', replace: true });
      return;
    }
    if (authStatus === 'unauthenticated' && pathname !== '/login') {
      void navigate({ to: '/login', replace: true });
      return;
    }
    if (authStatus === 'authenticated' && (pathname === '/login' || pathname === '/setup')) {
      void navigate({ to: '/', replace: true });
    }
  }, [authStatus, pathname, navigate]);

  const nextTheme = resolvedTheme === 'dark' ? 'light' : 'dark';
  const nextLocale = locale === 'zh-CN' ? 'en' : 'zh-CN';

  async function handleLogout(): Promise<void> {
    await performLogout(queryClient);
    await navigate({ to: '/login', replace: true });
  }

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <header className="border-b border-split bg-card">
        <div className="mx-auto flex h-14 w-full max-w-4xl items-center justify-between px-6">
          <Link to="/" className="flex items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight">{t('common:appName')}</h1>
            <span className="hidden text-xs text-muted-foreground sm:inline">
              {t('common:appTagline')}
            </span>
          </Link>

          <div className="flex items-center gap-2">
            {authStatus === 'authenticated' && authUser && (
              <>
                <Link
                  to="/settings/profile"
                  className="hidden text-sm font-medium hover:underline sm:inline"
                >
                  {authUser.displayName}
                </Link>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void handleLogout();
                  }}
                >
                  <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('auth:logout')}
                </Button>
              </>
            )}

            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                void setLocale(nextLocale);
              }}
            >
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              {nextLocale === 'en' ? t('common:languageEn') : t('common:languageZh')}
            </Button>

            <Button variant="secondary" size="sm" onClick={() => setTheme(nextTheme)}>
              {resolvedTheme === 'dark' ? (
                <Sun className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Moon className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {resolvedTheme === 'dark' ? t('common:switchToLight') : t('common:switchToDark')}
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-4xl flex-1 items-center justify-center p-6">
        {authStatus === 'booting' ? (
          <p className="text-sm text-muted-foreground">{t('auth:checkingSession')}</p>
        ) : (
          <Outlet />
        )}
      </main>
    </div>
  );
}

function HealthOverviewPage() {
  const { t } = useTranslation(['common', 'shell']);
  const authStatus = useAuthStore((state) => state.status);

  const healthQuery = useQuery({
    queryKey: ['platform', 'health'],
    queryFn: ({ signal }) => fetchHealth(signal),
    enabled: authStatus === 'authenticated',
    retry: false,
  });

  if (authStatus !== 'authenticated') {
    return null;
  }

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
    <Card className="w-full max-w-xl">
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

function NotFoundPage() {
  const { t } = useTranslation('common');
  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle>{t('notFoundTitle')}</CardTitle>
        <CardDescription>{t('notFoundDescription')}</CardDescription>
      </CardHeader>
      <CardContent>
        <Button asChild variant="secondary" size="sm">
          <Link to="/">{t('backHome')}</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

function StatusRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between px-3 py-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}

const rootRoute = createRootRoute({
  component: ShellLayout,
  notFoundComponent: NotFoundPage,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: HealthOverviewPage,
});

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/setup',
  component: SetupPage,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: LoginPage,
});

const profileSettingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/profile',
  component: ProfileSettingsPage,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  setupRoute,
  loginRoute,
  profileSettingsRoute,
]);

export function createAppRouter(initialPath?: string) {
  const history = initialPath
    ? createMemoryHistory({ initialEntries: [initialPath] })
    : createBrowserHistory();

  return createRouter({
    routeTree,
    history,
    defaultNotFoundComponent: NotFoundPage,
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
