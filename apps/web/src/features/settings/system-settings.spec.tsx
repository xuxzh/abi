import {
  BUILTIN_ROLE_PERMISSIONS,
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
  type SystemSettingsResponse,
} from '@abi/shared';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
import { ThemeProvider } from '@/app/theme-provider';
import { setAppLocale } from '@/i18n';
import { configureHttpAuthHandlers } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';

function jsonEnvelope<T>(data: T, status = 200) {
  return new Response(
    JSON.stringify({
      success: true,
      code: 0,
      data,
      timestamp: '2026-12-31T10:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

function errorEnvelope(status: number, errorCode: string, message: string, messageKey?: string) {
  return new Response(
    JSON.stringify({
      success: false,
      errorCode,
      ...(messageKey ? { messageKey } : {}),
      message,
      timestamp: '2026-12-31T10:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

const ADMIN_USER: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'admin',
  displayName: 'Platform Admin',
  email: 'admin@example.com',
  status: 'active',
  locale: 'zh-CN',
  roles: [{ id: 'a1b00000-0000-4000-8000-000000000001', code: 'admin', name: 'Admin', isBuiltin: true }],
  permissions: [...BUILTIN_ROLE_PERMISSIONS.admin],
};

const READER_USER: AuthUser = {
  id: '22222222-2222-4222-8222-222222222222',
  username: 'reader',
  displayName: 'Settings Reader',
  email: null,
  status: 'active',
  locale: 'zh-CN',
  roles: [
    {
      id: 'c1c00000-0000-4000-8000-000000000001',
      code: 'settings_reader',
      name: 'Settings Reader',
      isBuiltin: false,
    },
  ],
  permissions: ['system.settings.read'],
};

function makeSettings(version = 1, instanceName = 'ABI'): SystemSettingsResponse {
  return {
    items: [
      {
        key: 'instance.name',
        value: instanceName,
        version,
        updatedBy: null,
        updatedAt: '2026-12-31T10:00:00.000Z',
      },
      {
        key: 'instance.defaultLocale',
        value: 'zh-CN',
        version,
        updatedBy: null,
        updatedAt: '2026-12-31T10:00:00.000Z',
      },
      {
        key: 'security.passwordPolicy',
        value: { minLength: 8, requireCharClasses: 0, forbiddenUsername: true },
        version,
        updatedBy: null,
        updatedAt: '2026-12-31T10:00:00.000Z',
      },
      {
        key: 'security.sessionTtlHours',
        value: 168,
        version,
        updatedBy: null,
        updatedAt: '2026-12-31T10:00:00.000Z',
      },
      {
        key: 'audit.retentionDays',
        value: 90,
        version,
        updatedBy: null,
        updatedAt: '2026-12-31T10:00:00.000Z',
      },
    ],
  };
}

function makeAuthResponse(user: AuthUser): AuthTokenResponse {
  return {
    accessToken: `token-${user.username}`,
    expiresIn: 900,
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    user,
  };
}

function renderSettingsApp() {
  return render(
    <ThemeProvider defaultTheme="light">
      <App initialPath="/settings/system" />
    </ThemeProvider>,
  );
}

describe('SystemSettingsPage (fetch boundary)', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    document.title = 'ABI';
    useAuthStore.setState({
      status: 'booting',
      accessToken: null,
      user: null,
      sessionId: null,
      capabilities: null,
      capabilitiesLoaded: false,
      forbiddenNotice: null,
      sessionGeneration: 0,
      sessionExpiredNotice: false,
    });
    useUiStore.setState({ locale: 'zh-CN', sidebarCollapsed: false });
    await setAppLocale('zh-CN');
    configureHttpAuthHandlers({});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('allows read-only user to view settings with disabled inputs and no save button', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/setup/status')) return jsonEnvelope({ initialized: true });
      if (url.endsWith('/api/v1/system/public')) {
        return jsonEnvelope({
          instanceName: 'ABI',
          defaultLocale: 'zh-CN',
          passwordPolicy: { minLength: 8, requireCharClasses: 0, forbiddenUsername: true },
        });
      }
      if (url.endsWith('/api/v1/auth/refresh')) return jsonEnvelope(makeAuthResponse(READER_USER));
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(READER_USER.permissions));
      }
      if (url.endsWith('/api/v1/system/settings')) return jsonEnvelope(makeSettings(1));
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    renderSettingsApp();

    const nameInput = await screen.findByLabelText('实例显示名');
    expect(nameInput).toHaveValue('ABI');
    expect(nameInput).toBeDisabled();
    expect(screen.getByText('当前账号仅拥有查看权限，无法修改系统设置。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存更改' })).not.toBeInTheDocument();
  });

  it('sends changed items with optimistic lock version, updates document.title, and handles 409 CONFLICT', async () => {
    const user = userEvent.setup();
    let currentSettings = makeSettings(1, 'ABI');
    let nextPutConflicts = true;
    const putBodies: unknown[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/setup/status')) return jsonEnvelope({ initialized: true });
      if (url.endsWith('/api/v1/system/public')) {
        return jsonEnvelope({
          instanceName: 'ABI',
          defaultLocale: 'zh-CN',
          passwordPolicy: { minLength: 8, requireCharClasses: 0, forbiddenUsername: true },
        });
      }
      if (url.endsWith('/api/v1/auth/refresh')) return jsonEnvelope(makeAuthResponse(ADMIN_USER));
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.endsWith('/api/v1/system/settings') && method === 'GET') {
        return jsonEnvelope(currentSettings);
      }
      if (url.endsWith('/api/v1/system/settings') && method === 'PUT') {
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        putBodies.push(parsed);
        if (nextPutConflicts) {
          nextPutConflicts = false;
          currentSettings = makeSettings(2, 'Remote ABI');
          return errorEnvelope(
            409,
            'CONFLICT',
            '设置已被其他会话修改',
            'system.settingVersionConflict',
          );
        }
        currentSettings = makeSettings(3, 'Ruihui ABI');
        return jsonEnvelope(currentSettings);
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    renderSettingsApp();

    const nameInput = await screen.findByLabelText('实例显示名');
    await user.clear(nameInput);
    await user.type(nameInput, 'Local ABI');
    await user.click(screen.getByRole('button', { name: '保存更改' }));

    expect(
      await screen.findByText('保存冲突：设置已被其他会话更新，请重新加载最新配置后再修改。'),
    ).toBeInTheDocument();
    expect(putBodies[0]).toEqual({
      items: [{ key: 'instance.name', value: 'Local ABI', version: 1 }],
    });

    // Click reload latest inside the alert/header
    const reloadButtons = screen.getAllByRole('button', { name: '重新加载最新设置' });
    await user.click(reloadButtons[0]!);

    await waitFor(() => {
      expect(screen.getByLabelText('实例显示名')).toHaveValue('Remote ABI');
    });

    // Now save with latest version 2 -> succeeds and updates document.title
    const reloadedInput = screen.getByLabelText('实例显示名');
    await user.clear(reloadedInput);
    await user.type(reloadedInput, 'Ruihui ABI');
    await user.click(screen.getByRole('button', { name: '保存更改' }));

    expect(await screen.findByText('系统设置已保存并立即生效。')).toBeInTheDocument();
    expect(putBodies[1]).toEqual({
      items: [{ key: 'instance.name', value: 'Ruihui ABI', version: 2 }],
    });
    expect(document.title).toBe('Ruihui ABI');
    expect(screen.getByRole('heading', { level: 1, name: 'Ruihui ABI' })).toBeInTheDocument();
  });

  it('applies public instance.defaultLocale and instance.name when user has no personal or stored locale', async () => {
    window.localStorage.removeItem('abi-locale');
    const originalLanguage = window.navigator.language;
    Object.defineProperty(window.navigator, 'language', {
      value: 'fr-FR',
      configurable: true,
    });
    try {
      const noLocaleUser: AuthUser = { ...READER_USER, locale: null };
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/setup/status')) return jsonEnvelope({ initialized: true });
        if (url.endsWith('/api/v1/system/public')) {
          return jsonEnvelope({
            instanceName: 'Acme BI',
            defaultLocale: 'en',
            passwordPolicy: { minLength: 10, requireCharClasses: 2, forbiddenUsername: true },
          });
        }
        if (url.endsWith('/api/v1/auth/refresh')) return jsonEnvelope(makeAuthResponse(noLocaleUser));
        if (url.endsWith('/api/v1/nav/capabilities')) {
          return jsonEnvelope(projectNavigationCapabilities(noLocaleUser.permissions));
        }
        if (url.endsWith('/api/v1/system/settings')) return jsonEnvelope(makeSettings(1, 'Acme BI'));
        return errorEnvelope(404, 'NOT_FOUND', 'Not found');
      });

      renderSettingsApp();

      expect(await screen.findByRole('heading', { level: 1, name: 'Acme BI' })).toBeInTheDocument();
      await waitFor(() => {
        expect(useUiStore.getState().locale).toBe('en');
        expect(useUiStore.getState().instanceDefaultLocale).toBe('en');
      });
    } finally {
      Object.defineProperty(window.navigator, 'language', {
        value: originalLanguage,
        configurable: true,
      });
    }
  });

  it('displays and updates M4 exploration, egress, export, and budget settings with version locking', async () => {
    const user = userEvent.setup();
    const putBodies: unknown[] = [];
    const m4Settings: SystemSettingsResponse = {
      items: [
        ...makeSettings(1).items,
        {
          key: 'exploration.maxModelRows',
          value: 50,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T10:00:00.000Z',
        },
        {
          key: 'exploration.maxModelBytes',
          value: 16_384,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T10:00:00.000Z',
        },
        {
          key: 'exploration.maxModelCellChars',
          value: 256,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T10:00:00.000Z',
        },
        {
          key: 'explorationResult.retentionDays',
          value: 7,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T10:00:00.000Z',
        },
        {
          key: 'exploration.exportMaxRows',
          value: 5_000,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T10:00:00.000Z',
        },
        {
          key: 'exploration.exportMaxBytes',
          value: 10_485_760,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T10:00:00.000Z',
        },
        {
          key: 'exploration.exportRateLimitPerUserPerMinute',
          value: 5,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T10:00:00.000Z',
        },
        {
          key: 'agent.maxModelCallsPerTask',
          value: 10,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T10:00:00.000Z',
        },
        {
          key: 'agent.maxToolCallsPerTask',
          value: 15,
          version: 1,
          updatedBy: null,
          updatedAt: '2026-12-31T10:00:00.000Z',
        },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/api/v1/setup/status')) return jsonEnvelope({ initialized: true });
      if (url.endsWith('/api/v1/system/public')) {
        return jsonEnvelope({
          instanceName: 'ABI',
          defaultLocale: 'zh-CN',
          passwordPolicy: { minLength: 8, requireCharClasses: 0, forbiddenUsername: true },
        });
      }
      if (url.endsWith('/api/v1/auth/refresh')) return jsonEnvelope(makeAuthResponse(ADMIN_USER));
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.endsWith('/api/v1/system/settings') && method === 'GET') {
        return jsonEnvelope(m4Settings);
      }
      if (url.endsWith('/api/v1/system/settings') && method === 'PUT') {
        putBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return jsonEnvelope({
          items: m4Settings.items.map((item) =>
            item.key === 'exploration.maxModelRows'
              ? { ...item, value: 30, version: 2 }
              : item.key === 'agent.maxToolCallsPerTask'
                ? { ...item, value: 20, version: 2 }
                : item,
          ),
        });
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    renderSettingsApp();

    const maxRowsInput = await screen.findByLabelText('模型外发最大行数（1–500）');
    expect(maxRowsInput).toHaveValue(50);
    expect(screen.getByLabelText('探索结果保留天数（1–90）')).toHaveValue(7);
    expect(screen.getByLabelText('单次导出最大行数（100–10000）')).toHaveValue(5000);
    expect(screen.getByLabelText('导出频率限制（次/分钟，1–60）')).toHaveValue(5);
    expect(screen.getByLabelText('单任务最大模型调用次数（1–20）')).toHaveValue(10);
    const maxToolsInput = screen.getByLabelText('单任务最大工具调用次数（0–50）');
    expect(maxToolsInput).toHaveValue(15);

    await user.clear(maxRowsInput);
    await user.type(maxRowsInput, '30');
    await user.clear(maxToolsInput);
    await user.type(maxToolsInput, '20');
    await user.click(screen.getByRole('button', { name: '保存更改' }));

    expect(await screen.findByText('系统设置已保存并立即生效。')).toBeInTheDocument();
    expect(putBodies[0]).toEqual({
      items: [
        { key: 'exploration.maxModelRows', value: 30, version: 1 },
        { key: 'agent.maxToolCallsPerTask', value: 20, version: 1 },
      ],
    });
  });
});
