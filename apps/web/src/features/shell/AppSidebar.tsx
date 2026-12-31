import type { NavigationCapabilities } from '@abi/shared';
import { Link, useRouterState } from '@tanstack/react-router';
import {
  Database,
  History,
  LayoutGrid,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  TerminalSquare,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui';
import { cn } from '@/lib/cn';
import { useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';

interface NavEntry {
  readonly key: keyof NavigationCapabilities['nav'];
  readonly to: string;
  readonly matchPrefix: string;
  readonly labelKey: string;
  readonly icon: LucideIcon;
}

const FIXED_NAV_ENTRIES: readonly NavEntry[] = [
  {
    key: 'chat',
    to: '/workspace',
    matchPrefix: '/workspace',
    labelKey: 'shell:navNewChat',
    icon: MessageSquarePlus,
  },
  {
    key: 'pages',
    to: '/pages',
    matchPrefix: '/pages',
    labelKey: 'shell:navPages',
    icon: LayoutGrid,
  },
  {
    key: 'dataSources',
    to: '/data-sources',
    matchPrefix: '/data-sources',
    labelKey: 'shell:navDataSources',
    icon: Database,
  },
  {
    key: 'sqlWorkbench',
    to: '/sql-workbench',
    matchPrefix: '/sql-workbench',
    labelKey: 'shell:navSqlWorkbench',
    icon: TerminalSquare,
  },
  {
    key: 'recentChats',
    to: '/recent-chats',
    matchPrefix: '/recent-chats',
    labelKey: 'shell:navRecentChats',
    icon: History,
  },
  {
    key: 'settings',
    to: '/settings/profile',
    matchPrefix: '/settings',
    labelKey: 'shell:navSettings',
    icon: Settings,
  },
];

export function AppSidebar() {
  const { t } = useTranslation(['shell']);
  const capabilities = useAuthStore((state) => state.capabilities);
  const collapsed = useUiStore((state) => state.sidebarCollapsed);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  // Strictly fail-closed: render zero nav items when capabilities is null.
  const visibleItems = capabilities
    ? FIXED_NAV_ENTRIES.filter((entry) => capabilities.nav[entry.key])
    : [];

  return (
    <aside
      aria-label={t('shell:primaryNavLabel')}
      data-collapsed={collapsed ? 'true' : 'false'}
      className={cn(
        'flex shrink-0 flex-col border-r border-split bg-sidebar text-sidebar-foreground transition-all duration-150',
        collapsed ? 'w-14' : 'w-56',
      )}
    >
      <div className="flex h-11 items-center justify-end border-b border-split px-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={collapsed ? t('shell:expandSidebar') : t('shell:collapseSidebar')}
          aria-expanded={!collapsed}
          onClick={toggleSidebar}
          className="h-8 w-8 p-0"
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          ) : (
            <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
      </div>

      <nav className="flex flex-1 flex-col gap-1 p-2">
        {visibleItems.map((entry) => {
          const Icon = entry.icon;
          const isActive =
            pathname === entry.matchPrefix || pathname.startsWith(`${entry.matchPrefix}/`);
          const label = t(entry.labelKey);

          return (
            <Link
              key={entry.key}
              to={entry.to}
              title={collapsed ? label : undefined}
              className={cn(
                'flex items-center gap-2.5 rounded-sm px-2.5 py-2 text-sm font-medium transition-colors',
                isActive
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                collapsed && 'justify-center px-0',
              )}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              {!collapsed && <span className="truncate">{label}</span>}
            </Link>
          );
        })}
      </nav>
    </aside>
  );
}
