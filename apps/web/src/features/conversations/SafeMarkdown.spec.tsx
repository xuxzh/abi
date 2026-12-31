import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '@/i18n';
import { SafeMarkdown } from './SafeMarkdown';

function renderMarkdown(content: string) {
  return render(
    <I18nextProvider i18n={i18n}>
      <SafeMarkdown content={content} />
    </I18nextProvider>,
  );
}

describe('SafeMarkdown', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('renders headings, lists, blockquotes, tables, and safe https links', () => {
    renderMarkdown(
      [
        '# Heading One',
        '',
        '- Item A',
        '- Item B',
        '',
        '1. First',
        '2. Second',
        '',
        '> A blockquote note',
        '',
        '| Col A | Col B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '',
        'Visit [ABI Docs](https://example.com/docs) for details.',
      ].join('\n'),
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Heading One' })).toBeInTheDocument();
    expect(screen.getByText('Item A')).toBeInTheDocument();
    expect(screen.getByText('First')).toBeInTheDocument();
    expect(screen.getByText('A blockquote note')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Col A' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '2' })).toBeInTheDocument();

    const link = screen.getByRole('link', { name: 'ABI Docs' });
    expect(link).toHaveAttribute('href', 'https://example.com/docs');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  });

  it('renders fenced code blocks with syntax highlighting tokens and copy button', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    renderMarkdown(['```ts', 'const answer = 42; // meaning', '```'].join('\n'));

    expect(screen.getByText('ts')).toBeInTheDocument();
    expect(screen.getByText('const')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /copy code/i }));
    expect(writeText).toHaveBeenCalledWith('const answer = 42; // meaning');
  });

  it('blocks raw HTML, script tags, unsafe link protocols, and external images with zero img elements', () => {
    const { container } = renderMarkdown(
      [
        '<script>window.__xss = true;</script>',
        '<img src="https://evil.example/pixel.png" onerror="window.__xss=true" />',
        '<iframe src="https://evil.example/frame"></iframe>',
        '![tracking pixel](https://evil.example/track.png)',
        '[Click evil](javascript:alert(1))',
        '[Data link](data:text/html,<script>alert(1)</script>)',
      ].join('\n'),
    );

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect((window as unknown as { __xss?: boolean }).__xss).toBeUndefined();
    expect(screen.getByText(/<script>window\.__xss = true;<\/script>/)).toBeInTheDocument();
    expect(screen.getByText(/tracking pixel/i)).toBeInTheDocument();
  });
});
