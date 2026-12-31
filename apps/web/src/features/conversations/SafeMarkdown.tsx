import { Check, Copy } from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/cn';

const SAFE_LINK_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);

export function validateSafeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (SAFE_LINK_PROTOCOLS.has(parsed.protocol)) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

const CODE_TOKEN_REGEX =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|--[^\n]*|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|return|if|else|for|while|class|import|export|from|async|await|try|catch|throw|new|true|false|null|undefined|SELECT|FROM|WHERE|JOIN|ON|GROUP|BY|ORDER|LIMIT|AS|AND|OR|def|None|True|False)\b|\b\d+(?:\.\d+)?\b)/g;

function highlightCodeLine(line: string, lineIndex: number): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  CODE_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIndex = 0;

  while ((match = CODE_TOKEN_REGEX.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    let cls = 'text-foreground';
    if (
      token.startsWith('//') ||
      token.startsWith('/*') ||
      token.startsWith('--') ||
      token.startsWith('#')
    ) {
      cls = 'text-muted-foreground italic';
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith('`')) {
      cls = 'text-emerald-700 dark:text-emerald-400';
    } else if (/^\d/.test(token)) {
      cls = 'text-amber-700 dark:text-amber-400';
    } else {
      cls = 'text-sky-700 dark:text-sky-400 font-medium';
    }
    nodes.push(
      <span key={`${lineIndex}-${tokenIndex++}`} className={cls}>
        {token}
      </span>,
    );
    lastIndex = match.index + token.length;
  }
  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({ language, code }: { readonly language: string; readonly code: string }) {
  const { t } = useTranslation('conversations');
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  const lines = code.split('\n');

  return (
    <div className="my-2 overflow-hidden rounded-sm border border-border bg-muted/40">
      <div className="flex items-center justify-between border-b border-border bg-muted/70 px-3 py-1.5 text-xs">
        <span className="font-mono text-muted-foreground">{language || 'text'}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={t('copyCode')}
          className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3" aria-hidden="true" />
              <span>{t('copied')}</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" aria-hidden="true" />
              <span>{t('copyCode')}</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed">
        <code>
          {lines.map((line, index) => (
            <Fragment key={index}>
              {highlightCodeLine(line, index)}
              {index < lines.length - 1 ? '\n' : null}
            </Fragment>
          ))}
        </code>
      </pre>
    </div>
  );
}

const INLINE_PATTERN =
  /(!\[([^\]]*)\]\(([^)]+)\)|\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*)/g;

function renderInline(text: string, blockedImageLabel: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let keyIndex = 0;
  INLINE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = INLINE_PATTERN.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    if (match[1]?.startsWith('![')) {
      // Never auto-request or render external images (ADR 0004 Q41).
      const alt = (match[2] ?? '').trim() || 'image';
      nodes.push(
        <span
          key={`img-${keyIndex++}`}
          className="inline-block rounded-sm border border-dashed border-border px-1.5 py-0.5 text-xs text-muted-foreground"
        >
          {`[${blockedImageLabel}: ${alt}]`}
        </span>,
      );
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const label = match[4];
      const safeUrl = validateSafeUrl(match[5]);
      if (safeUrl) {
        nodes.push(
          <a
            key={`link-${keyIndex++}`}
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="text-primary underline underline-offset-2 hover:opacity-80"
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(
          <span key={`unsafe-link-${keyIndex++}`} className="text-muted-foreground">
            {label}
          </span>,
        );
      }
    } else if (match[6] !== undefined) {
      nodes.push(
        <code
          key={`code-${keyIndex++}`}
          className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.85em]"
        >
          {match[6]}
        </code>,
      );
    } else if (match[7] !== undefined) {
      nodes.push(<strong key={`bold-${keyIndex++}`}>{match[7]}</strong>);
    } else if (match[8] !== undefined) {
      nodes.push(<em key={`em-${keyIndex++}`}>{match[8]}</em>);
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed);
}

interface SafeMarkdownProps {
  readonly content: string;
  readonly className?: string;
}

/**
 * Zero-HTML-execution Markdown renderer for assistant messages (ADR 0004 Q41).
 * Renders React nodes directly without dangerouslySetInnerHTML, blocks external image requests,
 * and allows user-clicked links only for http:, https:, and mailto: URLs.
 */
export function SafeMarkdown({ content, className }: SafeMarkdownProps) {
  const { t } = useTranslation('conversations');
  const blockedImageLabel = t('blockedExternalImage');

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(line.trim());
    if (fenceMatch) {
      const language = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(<CodeBlock key={`cb-${blocks.length}`} language={language} code={codeLines.join('\n')} />);
      continue;
    }

    // Heading (# .. ######)
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2] ?? '';
      const contentNodes = renderInline(text, blockedImageLabel);
      const headingClass =
        level === 1
          ? 'mt-3 mb-1.5 text-lg font-semibold'
          : level === 2
            ? 'mt-3 mb-1.5 text-base font-semibold'
            : 'mt-2 mb-1 text-sm font-semibold';
      if (level === 1) blocks.push(<h1 key={`h-${blocks.length}`} className={headingClass}>{contentNodes}</h1>);
      else if (level === 2) blocks.push(<h2 key={`h-${blocks.length}`} className={headingClass}>{contentNodes}</h2>);
      else if (level === 3) blocks.push(<h3 key={`h-${blocks.length}`} className={headingClass}>{contentNodes}</h3>);
      else if (level === 4) blocks.push(<h4 key={`h-${blocks.length}`} className={headingClass}>{contentNodes}</h4>);
      else if (level === 5) blocks.push(<h5 key={`h-${blocks.length}`} className={headingClass}>{contentNodes}</h5>);
      else blocks.push(<h6 key={`h-${blocks.length}`} className={headingClass}>{contentNodes}</h6>);
      i += 1;
      continue;
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? '')) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim() !== '') {
        rows.push(splitTableRow(lines[i] ?? ''));
        i += 1;
      }
      blocks.push(
        <div key={`tbl-${blocks.length}`} className="my-2 overflow-x-auto">
          <table className="w-full border-collapse border border-border text-xs">
            <thead className="bg-muted/60">
              <tr>
                {headers.map((header, hIdx) => (
                  <th
                    key={hIdx}
                    className="border border-border px-2.5 py-1.5 text-left font-medium"
                  >
                    {renderInline(header, blockedImageLabel)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx} className="border border-border px-2.5 py-1.5">
                      {renderInline(row[cIdx] ?? '', blockedImageLabel)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (line.trimStart().startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trimStart().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trimStart().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote
          key={`bq-${blocks.length}`}
          className="my-2 border-l-2 border-border pl-3 text-muted-foreground"
        >
          {quoteLines.map((ql, idx) => (
            <p key={idx}>{renderInline(ql, blockedImageLabel)}</p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(/^\s*[-*]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${blocks.length}`} className="my-1.5 list-disc space-y-0.5 pl-5">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, blockedImageLabel)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={`ol-${blocks.length}`} className="my-1.5 list-decimal space-y-0.5 pl-5">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, blockedImageLabel)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (raw HTML stays escaped text nodes)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() !== '' &&
      !/^```/.test((lines[i] ?? '').trim()) &&
      !/^#{1,6}\s+/.test(lines[i] ?? '') &&
      !/^\s*[-*]\s+/.test(lines[i] ?? '') &&
      !/^\s*\d+\.\s+/.test(lines[i] ?? '') &&
      !(lines[i] ?? '').trimStart().startsWith('>')
    ) {
      paraLines.push(lines[i] ?? '');
      i += 1;
    }
    blocks.push(
      <p key={`p-${blocks.length}`} className="my-1.5 leading-relaxed whitespace-pre-wrap break-words">
        {renderInline(paraLines.join('\n'), blockedImageLabel)}
      </p>,
    );
  }

  return <div className={cn('text-sm text-foreground', className)}>{blocks}</div>;
}
