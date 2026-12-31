import type { NavigationCapabilities } from '@abi/shared';
import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Card, CardDescription, CardHeader, CardTitle, Separator } from '@/components/ui';
import { cn } from '@/lib/cn';
import { useAuthStore } from '@/stores/auth-store';

interface SettingsTabEntry {
  readonly key: keyof NavigationCapabilities['settings'];
  readonly to: string;
  readonly labelKey: string;
}

const SETTINGS_TABS: readonly SettingsTabEntry[] = [
  { key: 'profile', to: '/settings/profile', labelKey: 'settings:profileTab' },
  { key: 'users', to: '/settings/users', labelKey: 'settings:usersTab' },
  { key: 'roles', to: '/settings/roles', labelKey: 'settings:rolesTab' },
  { key: 'resourceGrants', to: '/settings/resource-grants', labelKey: 'settings:grantsTab' },
  { key: 'models', to: '/settings/models', labelKey: 'settings:modelsTab' },
  { key: 'systemSettings', to: '/settings/system', labelKey: 'settings:systemTab' },
  { key: 'audit', to: '/settings/audit', labelKey: 'settings:auditTab' },
];

export function SettingsLayout() {
  const { t } = useTranslation(['settings']);
  const capabilities = useAuthStore((state) => state.capabilities);
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  const visibleTabs = capabilities
    ? SETTINGS_TABS.filter((tab) => capabilities.settings[tab.key])
    : [];

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{t('settings:title')}</h2>
        <p className="text-sm text-muted-foreground">{t('settings:subtitle')}</p>
      </div>

      <nav
        aria-label={t('settings:title')}
        className="flex flex-wrap gap-1 border-b border-split pb-2"
      >
        {visibleTabs.map((tab) => {
          const isActive = pathname === tab.to || pathname.startsWith(`${tab.to}/`);
          return (
            <Link
              key={tab.key}
              to={tab.to}
              className={cn(
                'rounded-sm px-3 py-1.5 text-sm font-medium transition-colors',
                isActive
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              {t(tab.labelKey)}
            </Link>
          );
        })}
      </nav>

      <Separator className="sr-only" />

      <Outlet />
    </div>
  );
}

export function SettingsSlotPlaceholder({
  titleKey,
  descriptionKey,
}: {
  readonly titleKey: string;
  readonly descriptionKey: string;
}) {
  const { t } = useTranslation(['settings']);
  return (
    <Card className="w-full">
      <CardHeader>
        <CardTitle>{t(titleKey)}</CardTitle>
        <CardDescription>{t(descriptionKey)}</CardDescription>
      </CardHeader>
    </Card>
  );
}
