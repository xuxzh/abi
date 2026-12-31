import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { THEME_STORAGE_KEY, ThemeProvider } from './theme-provider';

describe('App M0 bootstrap status page', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.classList.remove('light', 'dark');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders health checks including unconfigured model and toggles theme', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'ok',
          service: 'abi-api',
          checks: {
            api: { status: 'ok' },
            database: { status: 'ok', type: 'postgres', majorVersion: 18 },
            storage: { status: 'ok' },
            sandbox: { status: 'placeholder' },
            model: { status: 'not_configured' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App />
      </ThemeProvider>,
    );

    expect(await screen.findByText('就绪 (PG 18)')).toBeInTheDocument();
    expect(screen.getByText('未配置')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '切换深色' }));
    expect(document.documentElement).toHaveClass('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('shows error state on non-JSON response and toggles system dark mode on first click', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    );

    try {
      const user = userEvent.setup();
      render(
        <ThemeProvider defaultTheme="system">
          <App />
        </ThemeProvider>,
      );

      expect(await screen.findByRole('alert')).toHaveTextContent('Invalid JSON response');
      expect(document.documentElement).toHaveClass('dark');

      await user.click(screen.getByRole('button', { name: '切换浅色' }));
      expect(document.documentElement).toHaveClass('light');
    } finally {
      getItemSpy.mockRestore();
      window.matchMedia = originalMatchMedia;
    }
  });
});
