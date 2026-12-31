import { z } from 'zod';
import type { ControlledQueryCellValue, ControlledQueryColumn } from './controlled-query.js';
import type { DataSourceEgressPolicy } from './data-sources.js';
import type { EgressDecision } from './egress-gate.js';
import type { ExplorationChartType } from './exploration.js';

export const EXPLORATION_EXPORT_FORMATS = ['csv', 'markdown'] as const;
export const ExplorationExportFormatSchema = z.enum(EXPLORATION_EXPORT_FORMATS);
export type ExplorationExportFormat = z.infer<typeof ExplorationExportFormatSchema>;

export const EXPLORATION_EXPORT_RATE_LIMIT_SCOPE = 'exploration_export';
export const EXPLORATION_EXPORT_MAX_ROWS_CEILING = 10_000;
export const EXPLORATION_EXPORT_MAX_BYTES_CEILING = 52_428_800;

export const ExplorationCsvExportRequestSchema = z
  .object({
    format: z.literal('csv'),
    resultId: z.string().uuid(),
  })
  .strict();

export const ExplorationMarkdownExportRequestSchema = z
  .object({
    format: z.literal('markdown'),
    presentationId: z.string().uuid().optional(),
    taskId: z.string().uuid().optional(),
  })
  .strict()
  .refine(
    (data) => Boolean(data.presentationId) !== Boolean(data.taskId),
    'Specify exactly one of presentationId or taskId for markdown export',
  );

export const ExplorationExportRequestSchema = z.discriminatedUnion('format', [
  ExplorationCsvExportRequestSchema,
  ExplorationMarkdownExportRequestSchema,
]);
export type ExplorationExportRequest = z.infer<typeof ExplorationExportRequestSchema>;

const LEADING_WHITESPACE_RE = /^[\s\u00a0\u2000-\u200b\ufeff]+/;
const FORMULA_TRIGGER_CHARS = new Set(['=', '+', '-', '@', '\t', '\r']);
const SAFE_NEGATIVE_DECIMAL_RE = /^-\d+(?:\.\d+)?$/;
const CSV_QUOTE_REQUIRED_RE = /[",\r\n]/;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/**
 * Neutralizes spreadsheet formula injection triggers (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * including leading ASCII/Unicode whitespace bypasses, while preserving exact legitimate
 * negative numeric strings (e.g. `-123.45`, `-123.4500`).
 */
export function guardCsvFormulaCell(raw: string): {
  readonly value: string;
  readonly guarded: boolean;
} {
  if (raw.length === 0) {
    return { value: raw, guarded: false };
  }

  // Exact negative decimal/integer without any leading whitespace is safe and kept verbatim.
  if (SAFE_NEGATIVE_DECIMAL_RE.test(raw)) {
    return { value: raw, guarded: false };
  }

  const firstRawChar = raw[0]!;
  if (FORMULA_TRIGGER_CHARS.has(firstRawChar)) {
    return { value: `'${raw}`, guarded: true };
  }

  const trimmedStart = raw.replace(LEADING_WHITESPACE_RE, '');
  const firstNonWs = trimmedStart[0];
  if (firstNonWs !== undefined && FORMULA_TRIGGER_CHARS.has(firstNonWs)) {
    return { value: `'${raw}`, guarded: true };
  }

  return { value: raw, guarded: false };
}

function escapeRfc4180Field(value: string): string {
  if (!CSV_QUOTE_REQUIRED_RE.test(value)) {
    return value;
  }
  return `"${value.replaceAll('"', '""')}"`;
}

function formatCsvCellRaw(cell: ControlledQueryCellValue): string {
  if (cell === null || cell === undefined) {
    return '';
  }
  if (typeof cell === 'boolean') {
    return cell ? 'true' : 'false';
  }
  return typeof cell === 'string' ? cell : String(cell);
}

export interface SerializeExplorationCsvInput {
  readonly columns: readonly ControlledQueryColumn[];
  readonly rows: readonly (readonly ControlledQueryCellValue[])[];
  readonly includeBom?: boolean;
}

export interface SerializedExplorationCsv {
  readonly content: string;
  readonly byteSize: number;
  readonly rowCount: number;
  readonly formulaGuardAppliedCount: number;
}

/**
 * Serializes controlled query columns and rows to RFC 4180 CSV with strict
 * spreadsheet formula injection protection on both headers and cell values.
 */
export function serializeExplorationCsv(
  input: SerializeExplorationCsvInput,
): SerializedExplorationCsv {
  let formulaGuardAppliedCount = 0;

  const encodeField = (raw: string): string => {
    const guarded = guardCsvFormulaCell(raw);
    if (guarded.guarded) {
      formulaGuardAppliedCount += 1;
    }
    return escapeRfc4180Field(guarded.value);
  };

  const lines: string[] = [];
  lines.push(input.columns.map((col) => encodeField(col.name)).join(','));

  for (const row of input.rows) {
    const fields: string[] = [];
    for (let i = 0; i < input.columns.length; i++) {
      fields.push(encodeField(formatCsvCellRaw(row[i] ?? null)));
    }
    lines.push(fields.join(','));
  }

  const body = lines.join('\r\n');
  const content = input.includeBom ? `\uFEFF${body}` : body;

  return {
    content,
    byteSize: utf8ByteLength(content),
    rowCount: input.rows.length,
    formulaGuardAppliedCount,
  };
}

export interface MarkdownKpiItem {
  readonly label: string;
  readonly value: string;
  readonly unit?: string;
  readonly comparisonNote?: string;
}

export interface MarkdownTableColumn {
  readonly name: string;
  readonly label?: string;
  readonly logicalType: ControlledQueryColumn['logicalType'];
}

export type MarkdownReportSection =
  | {
      readonly kind: 'kpi_cards';
      readonly title?: string;
      readonly items: readonly MarkdownKpiItem[];
    }
  | {
      readonly kind: 'table';
      readonly title?: string;
      readonly columns: readonly MarkdownTableColumn[];
      readonly rows: readonly (readonly ControlledQueryCellValue[])[];
      readonly truncated: boolean;
    }
  | {
      readonly kind: 'chart';
      readonly title?: string;
      readonly chartType: ExplorationChartType;
      readonly xColumn: string;
      readonly seriesLabels: readonly string[];
      readonly groupByColumn?: string;
      readonly unit?: string;
    };

export interface MarkdownQueryDisclosure {
  readonly dataSourceName: string;
  readonly sqlText: string;
  readonly sqlFingerprint: string;
  readonly rowCount: number;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly egressPolicy: DataSourceEgressPolicy;
  readonly egressDecision: EgressDecision;
}

export interface BuildExplorationMarkdownReportInput {
  readonly title: string;
  readonly periodLabel?: string | null;
  readonly generatedAt: string;
  readonly summaryText?: string | null;
  readonly dataSourceNames: readonly string[];
  readonly appliedMetricCodes?: readonly string[];
  readonly disclosureNotes?: string | null;
  readonly caveats?: readonly string[];
  readonly sections: readonly MarkdownReportSection[];
  readonly queries: readonly MarkdownQueryDisclosure[];
}

export interface BuiltExplorationMarkdownReport {
  readonly content: string;
  readonly byteSize: number;
  readonly rowCount: number;
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replaceAll('\r\n', ' ').replaceAll('\n', ' ').replaceAll('\r', ' ');
}

function formatMarkdownCell(cell: ControlledQueryCellValue): string {
  if (cell === null || cell === undefined) {
    return 'NULL';
  }
  if (typeof cell === 'boolean') {
    return cell ? 'true' : 'false';
  }
  return escapeMarkdownCell(typeof cell === 'string' ? cell : String(cell));
}

export function buildExplorationMarkdownReport(
  input: BuildExplorationMarkdownReportInput,
): BuiltExplorationMarkdownReport {
  const parts: string[] = [];
  let rowCount = 0;

  parts.push(`# ${input.title.replaceAll(/[\r\n]+/g, ' ').trim()}`);
  parts.push('');

  const metaLines: string[] = [];
  metaLines.push(`- **Generated at**: ${input.generatedAt}`);
  if (input.periodLabel) {
    metaLines.push(`- **Statistical period**: ${input.periodLabel}`);
  }
  if (input.dataSourceNames.length > 0) {
    metaLines.push(`- **Data source(s)**: ${input.dataSourceNames.join(', ')}`);
  }
  if (input.appliedMetricCodes && input.appliedMetricCodes.length > 0) {
    metaLines.push(
      `- **Applied metrics**: ${input.appliedMetricCodes.map((code) => `\`${code}\``).join(', ')}`,
    );
  }
  parts.push(metaLines.join('\n'));
  parts.push('');

  if (input.disclosureNotes) {
    parts.push(`> ${input.disclosureNotes.replaceAll(/\r?\n/g, '\n> ')}`);
    parts.push('');
  }

  if (input.summaryText && input.summaryText.trim().length > 0) {
    parts.push('## Summary');
    parts.push('');
    parts.push(input.summaryText.trim());
    parts.push('');
  }

  for (const section of input.sections) {
    if (section.kind === 'kpi_cards') {
      parts.push(`## ${section.title ?? 'Key Metrics'}`);
      parts.push('');
      parts.push('| Metric | Value | Note |');
      parts.push('| --- | --- | --- |');
      for (const item of section.items) {
        const displayVal = item.unit ? `${item.value} ${item.unit}` : item.value;
        parts.push(
          `| ${escapeMarkdownCell(item.label)} | ${escapeMarkdownCell(displayVal)} | ${escapeMarkdownCell(item.comparisonNote ?? '')} |`,
        );
      }
      parts.push('');
    } else if (section.kind === 'table') {
      rowCount += section.rows.length;
      parts.push(`## ${section.title ?? 'Result Table'}`);
      parts.push('');
      if (section.truncated) {
        parts.push('> Note: Result rows were truncated at the query or storage limit.');
        parts.push('');
      }
      const headers = section.columns.map((c) => escapeMarkdownCell(c.label ?? c.name));
      parts.push(`| ${headers.join(' | ')} |`);
      parts.push(`| ${section.columns.map(() => '---').join(' | ')} |`);
      for (const row of section.rows) {
        const cells: string[] = [];
        for (let i = 0; i < section.columns.length; i++) {
          cells.push(formatMarkdownCell(row[i] ?? null));
        }
        parts.push(`| ${cells.join(' | ')} |`);
      }
      parts.push('');
    } else if (section.kind === 'chart') {
      parts.push(`## ${section.title ?? 'Chart Summary'}`);
      parts.push('');
      parts.push(
        `- **Type**: \`${section.chartType}\`\n- **Dimension**: \`${section.xColumn}\`\n- **Series**: ${section.seriesLabels.map((s) => `\`${s}\``).join(', ')}${section.groupByColumn ? `\n- **Group by**: \`${section.groupByColumn}\`` : ''}${section.unit ? `\n- **Unit**: ${section.unit}` : ''}`,
      );
      parts.push('');
    }
  }

  if (input.queries.length > 0) {
    parts.push('## SQL Disclosures');
    parts.push('');
    for (const q of input.queries) {
      const truncNote = q.truncated ? ' (truncated)' : '';
      parts.push(
        `### ${q.dataSourceName} — ${q.rowCount} rows${truncNote}, ${q.durationMs} ms`,
      );
      parts.push('');
      parts.push(
        `- Egress policy: \`${q.egressPolicy}\` / Decision: \`${q.egressDecision}\`\n- SQL fingerprint: \`${q.sqlFingerprint}\``,
      );
      parts.push('');
      parts.push('```sql');
      parts.push(q.sqlText.trim());
      parts.push('```');
      parts.push('');
    }
  }

  if (input.caveats && input.caveats.length > 0) {
    parts.push('## Caveats & Limitations');
    parts.push('');
    for (const caveat of input.caveats) {
      parts.push(`- ${caveat.replaceAll(/[\r\n]+/g, ' ').trim()}`);
    }
    parts.push('');
  }

  parts.push(
    '_Results are produced by read-only exploration queries; correlation does not imply causation._',
  );

  const content = parts.join('\n').trimEnd() + '\n';
  return {
    content,
    byteSize: utf8ByteLength(content),
    rowCount,
  };
}

/**
 * Produces a safe attachment filename free of path separators, control chars, or quotes.
 */
export function sanitizeExportFilename(baseName: string, extension: 'csv' | 'md'): string {
  const withoutControls = Array.from(baseName)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');

  const cleaned = withoutControls
    .replaceAll(/[/\\?%*:|"<>]/g, '-')
    .replaceAll(/\.\.+/g, '')
    .replaceAll(/-+/g, '-')
    .trim()
    .replace(/^[-.\s]+|[-.\s]+$/g, '')
    .slice(0, 80);

  const stem = cleaned.length > 0 ? cleaned : 'exploration-export';
  return `${stem}.${extension}`;
}

/**
 * Builds an RFC 5987 safe `Content-Disposition: attachment` header with an ASCII fallback
 * and UTF-8 percent-encoded `filename*`.
 */
export function buildContentDispositionAttachment(
  baseName: string,
  extension: 'csv' | 'md',
): string {
  const utf8Filename = sanitizeExportFilename(baseName, extension);
  const asciiStem = utf8Filename
    .slice(0, -(extension.length + 1))
    .replaceAll(/[^A-Za-z0-9._-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const asciiFilename = `${asciiStem.length > 0 ? asciiStem : 'exploration-export'}.${extension}`;
  const encodedUtf8 = encodeURIComponent(utf8Filename).replaceAll(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodedUtf8}`;
}
