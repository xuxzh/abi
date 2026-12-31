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
import { Globe, LogOut, Moon, Sun, X } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui';
import { AuditLogsPage } from '@/features/audit';
import {
  ConversationWorkbenchPage,
  RecentChatsPage,
  useExplorationExportSlots,
} from '@/features/conversations';
import { DataSourcesPage } from '@/features/data-sources';
import { ModelsManagementPage } from '@/features/models';
import { SqlWorkbenchPage } from '@/features/sql-workbench';
import { AcceptInvitePage } from '@/features/auth/AcceptInvitePage';
import { LoginPage } from '@/features/auth/LoginPage';
import { SetupPage } from '@/features/auth/SetupPage';
import {
  NAV_CAPABILITIES_QUERY_KEY,
  fetchNavigationCapabilities,
  initializeAuthSession,
  performLogout,
  syncAuthAndCapabilities,
} from '@/features/auth/auth-api';
import { ProfileSettingsPage } from '@/features/profile';
import { ResourceGrantsManagementPage } from '@/features/resource-grants';
import { RolesManagementPage } from '@/features/roles/RolesManagementPage';
import {
  PUBLIC_SYSTEM_INFO_QUERY_KEY,
  SystemSettingsPage,
  applyInstanceTitle,
  fetchPublicSystemInfo,
} from '@/features/settings';
import { UsersManagementPage } from '@/features/users/UsersManagementPage';
import { AppSidebar } from '@/features/shell/AppSidebar';
import { ForbiddenPage } from '@/features/shell/ForbiddenPage';
import { PagesPlaceholderPage } from '@/features/shell/MilestonePlaceholders';
import { SettingsLayout } from '@/features/shell/SettingsLayout';
import { hasExplicitStoredLocale } from '@/i18n';
import { configureHttpAuthHandlers } from '@/lib/http';
import { clearSessionAndCaches, useAuthStore } from '@/stores/auth-store';
import { broadcastAuthLogout, subscribeAuthSync } from '@/stores/auth-sync';
import { useUiStore } from '@/stores/ui-store';
import { useTheme } from './theme-provider';

function ShellLayout() {
  const { t } = useTranslation(['common', 'shell', 'auth']);
  const { resolvedTheme, setTheme } = useTheme();
  const locale = useUiStore((state) => state.locale);
  const setLocale = useUiStore((state) => state.setLocale);
  const authStatus = useAuthStore((state) => state.status);
  const authUser = useAuthStore((state) => state.user);
  const capabilities = useAuthStore((state) => state.capabilities);
  const forbiddenNotice = useAuthStore((state) => state.forbiddenNotice);
  const dismissForbiddenNotice = useAuthStore((state) => state.dismissForbiddenNotice);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  useEffect(() => {
    configureHttpAuthHandlers({
      queryClient,
      onSessionExpired: () => {
        const hadAuthenticatedUser =
          useAuthStore.getState().user !== null ||
          useAuthStore.getState().status === 'authenticated';
        clearSessionAndCaches(queryClient, {
          nextStatus: 'unauthenticated',
          expiredNotice: true,
        });
        if (hadAuthenticatedUser) {
          broadcastAuthLogout();
        }
      },
      onForbidden: (error) => {
        useAuthStore.getState().setForbiddenNotice(error.message);
        void syncAuthAndCapabilities(queryClient);
      },
    });
    if (useAuthStore.getState().status === 'booting') {
      void initializeAuthSession(queryClient);
    }

    return subscribeAuthSync((message) => {
      if (message.type === 'logout') {
        const state = useAuthStore.getState();
        if (state.user !== null || state.status === 'authenticated') {
          clearSessionAndCaches(queryClient, {
            nextStatus: 'unauthenticated',
            expiredNotice: false,
          });
        }
        return;
      }

      if (message.type === 'identity_changed') {
        const state = useAuthStore.getState();
        const sameIdentity =
          state.user !== null &&
          state.user.id === message.userId &&
          state.sessionId === message.sessionId;
        if (!sameIdentity) {
          clearSessionAndCaches(queryClient, {
            nextStatus: 'unauthenticated',
            expiredNotice: false,
          });
          void initializeAuthSession(queryClient);
        }
      }
    });
  }, [queryClient]);

  const publicInfoQuery = useQuery({
    queryKey: PUBLIC_SYSTEM_INFO_QUERY_KEY,
    queryFn: ({ signal }) => fetchPublicSystemInfo(signal),
    retry: false,
    staleTime: 60_000,
  });

  useEffect(() => {
    if (publicInfoQuery.data) {
      applyInstanceTitle(publicInfoQuery.data.instanceName);
      useUiStore.getState().setInstanceDefaultLocale(publicInfoQuery.data.defaultLocale);
      if (!authUser?.locale && !hasExplicitStoredLocale()) {
        void useUiStore.getState().resetLocaleToDefault(publicInfoQuery.data.defaultLocale);
      }
    }
  }, [publicInfoQuery.data, authUser?.locale]);

  const capabilitiesQuery = useQuery({
    queryKey: NAV_CAPABILITIES_QUERY_KEY,
    queryFn: ({ signal }) => fetchNavigationCapabilities(signal),
    enabled: authStatus === 'authenticated',
    retry: false,
  });

  useEffect(() => {
    if (capabilitiesQuery.isSuccess && useAuthStore.getState().status === 'authenticated') {
      useAuthStore.getState().setCapabilities(capabilitiesQuery.data);
    }
  }, [capabilitiesQuery.isSuccess, capabilitiesQuery.data]);

  useEffect(() => {
    if (authStatus === 'booting') {
      return;
    }
    if (authStatus === 'needs_setup' && pathname !== '/setup') {
      void navigate({ to: '/setup', replace: true });
      return;
    }
    if (authStatus === 'unauthenticated' && pathname !== '/login' && !pathname.startsWith('/invite/')) {
      void navigate({ to: '/login', replace: true });
      return;
    }
    if (authStatus === 'authenticated' && (pathname === '/login' || pathname === '/setup')) {
      const target = capabilities?.defaultRoute ?? '/';
      void navigate({ to: target, replace: true });
    }
  }, [authStatus, capabilities, pathname, navigate]);

  const nextTheme = resolvedTheme === 'dark' ? 'light' : 'dark';
  const nextLocale = locale === 'zh-CN' ? 'en' : 'zh-CN';
  const isAuthenticated = authStatus === 'authenticated';

  async function handleLogout(): Promise<void> {
    await performLogout(queryClient);
    await navigate({ to: '/login', replace: true });
  }

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="border-b border-split bg-card">
        <div className="flex h-14 w-full items-center justify-between px-4 sm:px-6">
          <Link to={isAuthenticated && capabilities ? capabilities.defaultRoute : '/'} className="flex items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight">
              {publicInfoQuery.data?.instanceName || t('common:appName')}
            </h1>
            <span className="hidden text-xs text-muted-foreground sm:inline">
              {t('common:appTagline')}
            </span>
          </Link>

          <div className="flex items-center gap-2">
            {isAuthenticated && authUser && (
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

      <div className="flex flex-1 min-h-0">
        {isAuthenticated && <AppSidebar />}

        <main className="flex flex-1 flex-col p-6 overflow-y-auto">
          {isAuthenticated && forbiddenNotice && (
            <div className="mx-auto mb-4 w-full max-w-5xl">
              <Alert variant="destructive" className="flex items-center justify-between gap-3">
                <span>{t('shell:forbiddenBanner', { message: forbiddenNotice })}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t('common:dismiss')}
                  onClick={dismissForbiddenNotice}
                  className="h-7 w-7 shrink-0 p-0"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </Button>
              </Alert>
            </div>
          )}

          {authStatus === 'booting' ? (
            <div className="flex flex-1 items-center justify-center">
              <p className="text-sm text-muted-foreground">{t('auth:checkingSession')}</p>
            </div>
          ) : isAuthenticated && !capabilities && capabilitiesQuery.isError ? (
            <div className="flex flex-1 items-center justify-center">
              <Card className="w-full max-w-md">
                <CardHeader>
                  <CardTitle>{t('shell:forbiddenTitle')}</CardTitle>
                  <CardDescription>
                    {capabilitiesQuery.error instanceof Error
                      ? capabilitiesQuery.error.message
                      : String(capabilitiesQuery.error)}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      void capabilitiesQuery.refetch();
                    }}
                  >
                    {t('common:retry')}
                  </Button>
                </CardContent>
              </Card>
            </div>
          ) : isAuthenticated ? (
            <div className="flex-1 w-full">
              <Outlet />
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center">
              <Outlet />
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

function LandingRedirectPage() {
  const { t } = useTranslation(['shell']);
  const authStatus = useAuthStore((state) => state.status);
  const capabilities = useAuthStore((state) => state.capabilities);
  const navigate = useNavigate();

  useEffect(() => {
    if (authStatus === 'authenticated' && capabilities) {
      void navigate({ to: capabilities.defaultRoute, replace: true });
    }
  }, [authStatus, capabilities, navigate]);

  if (authStatus !== 'authenticated') {
    return null;
  }

  return (
    <div className="flex items-center justify-center py-12">
      <p className="text-sm text-muted-foreground">{t('shell:loadingCapabilities')}</p>
    </div>
  );
}

function SettingsIndexRedirect() {
  const navigate = useNavigate();

  useEffect(() => {
    void navigate({ to: '/settings/profile', replace: true });
  }, [navigate]);

  return null;
}

function CapabilityGate({
  allowed,
  children,
}: {
  readonly allowed: boolean;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation(['shell']);
  const authStatus = useAuthStore((state) => state.status);
  const capabilitiesLoaded = useAuthStore((state) => state.capabilitiesLoaded);

  if (authStatus !== 'authenticated') {
    return null;
  }

  // Strictly fail-closed until server capabilities are fetched.
  if (!capabilitiesLoaded) {
    return (
      <div className="flex items-center justify-center py-12">
        <p className="text-sm text-muted-foreground">{t('shell:loadingCapabilities')}</p>
      </div>
    );
  }

  if (!allowed) {
    return <ForbiddenPage />;
  }

  return <>{children}</>;
}

function WorkspaceRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.nav.chat));
  const { renderPresentationActions, renderTableActions } = useExplorationExportSlots();
  return (
    <CapabilityGate allowed={allowed}>
      <ConversationWorkbenchPage
        renderPresentationActions={renderPresentationActions}
        renderTableActions={renderTableActions}
      />
    </CapabilityGate>
  );
}

function WorkspaceConversationRoutePage() {
  const { conversationId } = workspaceConversationRoute.useParams();
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.nav.chat));
  const { renderPresentationActions, renderTableActions } = useExplorationExportSlots();
  return (
    <CapabilityGate allowed={allowed}>
      <ConversationWorkbenchPage
        conversationId={conversationId}
        renderPresentationActions={renderPresentationActions}
        renderTableActions={renderTableActions}
      />
    </CapabilityGate>
  );
}

function PagesRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.nav.pages));
  return (
    <CapabilityGate allowed={allowed}>
      <PagesPlaceholderPage />
    </CapabilityGate>
  );
}

function DataSourcesRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.nav.dataSources));
  return (
    <CapabilityGate allowed={allowed}>
      <DataSourcesPage />
    </CapabilityGate>
  );
}

function SqlWorkbenchRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.nav.sqlWorkbench));
  return (
    <CapabilityGate allowed={allowed}>
      <SqlWorkbenchPage />
    </CapabilityGate>
  );
}

function RecentChatsRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.nav.recentChats));
  return (
    <CapabilityGate allowed={allowed}>
      <RecentChatsPage />
    </CapabilityGate>
  );
}

function ProfileSettingsRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.settings.profile));
  return (
    <CapabilityGate allowed={allowed}>
      <ProfileSettingsPage />
    </CapabilityGate>
  );
}

function UsersSettingsRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.settings.users));
  return (
    <CapabilityGate allowed={allowed}>
      <UsersManagementPage />
    </CapabilityGate>
  );
}

function RolesSettingsRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.settings.roles));
  return (
    <CapabilityGate allowed={allowed}>
      <RolesManagementPage />
    </CapabilityGate>
  );
}

function ResourceGrantsSettingsRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.settings.resourceGrants));
  return (
    <CapabilityGate allowed={allowed}>
      <ResourceGrantsManagementPage />
    </CapabilityGate>
  );
}

function ModelsSettingsRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.settings.models));
  return (
    <CapabilityGate allowed={allowed}>
      <ModelsManagementPage />
    </CapabilityGate>
  );
}

function SystemSettingsRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.settings.systemSettings));
  return (
    <CapabilityGate allowed={allowed}>
      <SystemSettingsPage />
    </CapabilityGate>
  );
}

function AuditSettingsRoutePage() {
  const allowed = useAuthStore((state) => Boolean(state.capabilities?.settings.audit));
  return (
    <CapabilityGate allowed={allowed}>
      <AuditLogsPage />
    </CapabilityGate>
  );
}

function NotFoundPage() {
  const { t } = useTranslation('common');
  const defaultRoute = useAuthStore((state) => state.capabilities?.defaultRoute ?? '/');
  return (
    <Card className="mx-auto w-full max-w-md">
      <CardHeader>
        <CardTitle>{t('notFoundTitle')}</CardTitle>
        <CardDescription>{t('notFoundDescription')}</CardDescription>
      </CardHeader>
      <CardContent>
        <Button asChild variant="secondary" size="sm">
          <Link to={defaultRoute}>{t('backHome')}</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

const rootRoute = createRootRoute({
  component: ShellLayout,
  notFoundComponent: NotFoundPage,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: LandingRedirectPage,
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

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/invite/$token',
  component: AcceptInvitePage,
});

const workspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/workspace',
  component: WorkspaceRoutePage,
});

const workspaceConversationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/workspace/$conversationId',
  component: WorkspaceConversationRoutePage,
});

const pagesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pages',
  component: PagesRoutePage,
});

const dataSourcesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/data-sources',
  component: DataSourcesRoutePage,
});

const sqlWorkbenchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sql-workbench',
  component: SqlWorkbenchRoutePage,
});

const recentChatsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/recent-chats',
  component: RecentChatsRoutePage,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: SettingsLayout,
});

const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/',
  component: SettingsIndexRedirect,
});

const profileSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/profile',
  component: ProfileSettingsRoutePage,
});

const usersSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/users',
  component: UsersSettingsRoutePage,
});

const rolesSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/roles',
  component: RolesSettingsRoutePage,
});

const resourceGrantsSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/resource-grants',
  component: ResourceGrantsSettingsRoutePage,
});

const modelsSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/models',
  component: ModelsSettingsRoutePage,
});

const systemSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/system',
  component: SystemSettingsRoutePage,
});

const auditSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/audit',
  component: AuditSettingsRoutePage,
});

const settingsRouteTree = settingsRoute.addChildren([
  settingsIndexRoute,
  profileSettingsRoute,
  usersSettingsRoute,
  rolesSettingsRoute,
  resourceGrantsSettingsRoute,
  modelsSettingsRoute,
  systemSettingsRoute,
  auditSettingsRoute,
]);

const routeTree = rootRoute.addChildren([
  indexRoute,
  setupRoute,
  loginRoute,
  inviteRoute,
  workspaceRoute,
  workspaceConversationRoute,
  pagesRoute,
  dataSourcesRoute,
  sqlWorkbenchRoute,
  recentChatsRoute,
  settingsRouteTree,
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
