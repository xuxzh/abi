import {
  AnalysisChartBlockSchema,
  EXPLORATION_CHART_TYPES,
  type AnalysisChartBlock,
  type ControlledQueryCellValue,
  type ExplorationChartType,
  type ExplorationQueryResultMeta,
} from '@abi/shared';
import type { EChartsOption } from 'echarts';
import {
  formatExactDecimalLabel,
  isNumericLogicalType,
  parseDecimalForChart,
} from './exploration-format';

const ALLOWED_CHART_TYPE_SET = new Set<string>(EXPLORATION_CHART_TYPES);

const SAFE_PALETTE = [
  '#2563eb',
  '#0d9488',
  '#d97706',
  '#7c3aed',
  '#dc2626',
  '#0284c7',
  '#65a30d',
  '#db2777',
] as const;

export type SafeEChartsAdapterResult =
  | {
      readonly ok: true;
      readonly chartType: ExplorationChartType;
      readonly option: EChartsOption;
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid_chart_contract'
        | 'unsupported_chart_type'
        | 'result_id_mismatch'
        | 'unknown_column'
        | 'no_plottable_data';
      readonly detail: string;
    };

interface ExactDatum {
  readonly value: number | null;
  readonly exactText: string | null;
}

interface ScatterDatum {
  readonly value: [number, number] | [string, number];
  readonly exactXText: string;
  readonly exactYText: string;
  readonly xLabel: string;
}

function formatTooltipItemText(params: unknown, unit?: string): string {
  const list = Array.isArray(params) ? params : [params];
  const lines: string[] = [];

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const seriesName = typeof item.seriesName === 'string' ? item.seriesName : '';
    const axisLabel =
      typeof item.axisValueLabel === 'string' && item.axisValueLabel.length > 0
        ? item.axisValueLabel
        : typeof item.name === 'string'
          ? item.name
          : '';
    const dataObj =
      item.data && typeof item.data === 'object' && !Array.isArray(item.data)
        ? (item.data as Record<string, unknown>)
        : null;

    if (lines.length === 0 && axisLabel) {
      lines.push(axisLabel);
    }

    if (dataObj && typeof dataObj.exactXText === 'string' && typeof dataObj.exactYText === 'string') {
      const yFormatted = formatExactDecimalLabel(dataObj.exactYText, unit);
      const label = seriesName ? `${seriesName}: ` : '';
      lines.push(`${label}(${dataObj.exactXText}, ${yFormatted})`);
      continue;
    }

    const exactText = dataObj && typeof dataObj.exactText === 'string' ? dataObj.exactText : null;
    const percentText =
      typeof item.percent === 'number' && Number.isFinite(item.percent)
        ? ` (${item.percent}%)`
        : '';

    if (exactText !== null) {
      const valStr = formatExactDecimalLabel(exactText, unit);
      lines.push(seriesName ? `${seriesName}: ${valStr}${percentText}` : `${valStr}${percentText}`);
    } else if (item.value !== null && item.value !== undefined) {
      const valStr = formatExactDecimalLabel(String(item.value), unit);
      lines.push(seriesName ? `${seriesName}: ${valStr}${percentText}` : `${valStr}${percentText}`);
    }
  }

  return lines.join('\n');
}

function asCategoryLabel(value: ControlledQueryCellValue): string {
  if (value === null) return '(null)';
  return String(value);
}

/**
 * Pure declarative S11 -> ECharts whitelist security adapter (ADR 0005 Q8).
 *
 * Strictly enforces:
 * - Only `line` | `bar` | `area` | `pie` | `scatter` chart types.
 * - Strict Zod validation rejecting any raw ECharts option, custom JS formatter,
 *   renderItem, HTML, or prototype-injected keys.
 * - Exact column lookup against the server-verified `ExplorationQueryResultMeta`.
 * - `renderMode: 'richText'` tooltips using only plain text formatted from exact decimal strings.
 */
export function buildSafeEChartsOption(
  rawBlock: AnalysisChartBlock,
  result: ExplorationQueryResultMeta,
  rows: readonly (readonly ControlledQueryCellValue[])[],
): SafeEChartsAdapterResult {
  const parsed = AnalysisChartBlockSchema.safeParse(rawBlock);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'invalid_chart_contract',
      detail: parsed.error.issues.map((i) => i.message).join('; ') || 'Invalid chart contract',
    };
  }

  const block = parsed.data;
  if (!ALLOWED_CHART_TYPE_SET.has(block.chartType)) {
    return {
      ok: false,
      reason: 'unsupported_chart_type',
      detail: `Unsupported chart type: ${String(block.chartType)}`,
    };
  }

  if (block.resultId !== result.id) {
    return {
      ok: false,
      reason: 'result_id_mismatch',
      detail: 'Chart block resultId does not match the provided exploration result',
    };
  }

  const columnIndexMap = new Map<string, number>();
  result.columns.forEach((col, idx) => {
    columnIndexMap.set(col.name, idx);
  });

  const xIdx = columnIndexMap.get(block.xColumn);
  if (xIdx === undefined) {
    return {
      ok: false,
      reason: 'unknown_column',
      detail: `Unknown xColumn: ${block.xColumn}`,
    };
  }

  const groupIdx = block.groupByColumn ? columnIndexMap.get(block.groupByColumn) : undefined;
  if (block.groupByColumn && groupIdx === undefined) {
    return {
      ok: false,
      reason: 'unknown_column',
      detail: `Unknown groupByColumn: ${block.groupByColumn}`,
    };
  }

  const seriesMeta: Array<{
    readonly colIdx: number;
    readonly label: string;
    readonly unit?: string;
  }> = [];

  for (const s of block.series) {
    const idx = columnIndexMap.get(s.column);
    if (idx === undefined) {
      return {
        ok: false,
        reason: 'unknown_column',
        detail: `Unknown series column: ${s.column}`,
      };
    }
    seriesMeta.push({
      colIdx: idx,
      label: s.label ?? s.column,
      unit: s.unit ?? block.unit,
    });
  }

  const warnings: string[] = [];
  const defaultUnit = block.unit ?? seriesMeta[0]?.unit;

  const baseOption: EChartsOption = {
    animation: false,
    color: [...SAFE_PALETTE],
    tooltip: {
      trigger: block.chartType === 'pie' || block.chartType === 'scatter' ? 'item' : 'axis',
      renderMode: 'richText',
      confine: true,
      formatter: (params: unknown) => formatTooltipItemText(params, defaultUnit),
    },
  };

  if (block.chartType === 'pie') {
    const primary = seriesMeta[0]!;
    if (seriesMeta.length > 1) {
      warnings.push('pie_single_series_only');
    }
    const pieData: Array<{ name: string; value: number; exactText: string }> = [];
    for (const row of rows) {
      const parsedNum = parseDecimalForChart(row[primary.colIdx] ?? null);
      if (!parsedNum) continue;
      pieData.push({
        name: asCategoryLabel(row[xIdx] ?? null),
        value: parsedNum.numericValue,
        exactText: parsedNum.exactText,
      });
    }
    if (pieData.length === 0) {
      return {
        ok: false,
        reason: 'no_plottable_data',
        detail: 'No numeric rows available for pie chart',
      };
    }
    return {
      ok: true,
      chartType: 'pie',
      warnings,
      option: {
        ...baseOption,
        legend: {
          type: 'scroll',
          bottom: 0,
        },
        series: [
          {
            type: 'pie',
            name: primary.label,
            radius: ['35%', '68%'],
            avoidLabelOverlap: true,
            label: {
              formatter: '{b}',
            },
            data: pieData,
          },
        ],
      },
    };
  }

  if (block.chartType === 'scatter') {
    const xColMeta = result.columns[xIdx]!;
    const isNumericX = isNumericLogicalType(xColMeta.logicalType);

    const groupedSeries = new Map<string, ScatterDatum[]>();

    for (const row of rows) {
      const rawX = row[xIdx] ?? null;
      const xParsed = isNumericX ? parseDecimalForChart(rawX) : null;
      const xLabel = asCategoryLabel(rawX);

      if (isNumericX && !xParsed) continue;

      if (groupIdx !== undefined) {
        const primary = seriesMeta[0]!;
        const yParsed = parseDecimalForChart(row[primary.colIdx] ?? null);
        if (!yParsed) continue;
        const groupName = asCategoryLabel(row[groupIdx] ?? null);
        const list = groupedSeries.get(groupName) ?? [];
        list.push({
          value: isNumericX ? [xParsed!.numericValue, yParsed.numericValue] : [xLabel, yParsed.numericValue],
          exactXText: isNumericX ? xParsed!.exactText : xLabel,
          exactYText: yParsed.exactText,
          xLabel,
        });
        groupedSeries.set(groupName, list);
      } else {
        for (const s of seriesMeta) {
          const yParsed = parseDecimalForChart(row[s.colIdx] ?? null);
          if (!yParsed) continue;
          const list = groupedSeries.get(s.label) ?? [];
          list.push({
            value: isNumericX ? [xParsed!.numericValue, yParsed.numericValue] : [xLabel, yParsed.numericValue],
            exactXText: isNumericX ? xParsed!.exactText : xLabel,
            exactYText: yParsed.exactText,
            xLabel,
          });
          groupedSeries.set(s.label, list);
        }
      }
    }

    if (groupedSeries.size === 0) {
      return {
        ok: false,
        reason: 'no_plottable_data',
        detail: 'No plottable points available for scatter chart',
      };
    }

    const categories = isNumericX
      ? undefined
      : Array.from(new Set(rows.map((r) => asCategoryLabel(r[xIdx] ?? null))));

    return {
      ok: true,
      chartType: 'scatter',
      warnings,
      option: {
        ...baseOption,
        legend: {
          type: 'scroll',
          top: 0,
        },
        grid: { left: 56, right: 20, top: 36, bottom: 36, containLabel: true },
        xAxis: isNumericX
          ? { type: 'value', name: block.xColumn }
          : { type: 'category', data: categories },
        yAxis: {
          type: 'value',
          name: block.valueLabel ?? block.unit ?? undefined,
        },
        series: Array.from(groupedSeries.entries()).map(([name, data]) => ({
          name,
          type: 'scatter' as const,
          symbolSize: 8,
          data: data as unknown as Array<{ value: [number, number] | [string, number] }>,
        })),
      },
    };
  }

  // line, bar, area
  const isArea = block.chartType === 'area';
  const echartsType: 'line' | 'bar' = block.chartType === 'bar' ? 'bar' : 'line';

  const categories: string[] = [];
  const categoryIndex = new Map<string, number>();
  for (const row of rows) {
    const label = asCategoryLabel(row[xIdx] ?? null);
    if (!categoryIndex.has(label)) {
      categoryIndex.set(label, categories.length);
      categories.push(label);
    }
  }

  const seriesList: Array<{ name: string; data: ExactDatum[] }> = [];

  if (groupIdx !== undefined) {
    const primary = seriesMeta[0]!;
    if (seriesMeta.length > 1) {
      warnings.push('grouped_single_series_only');
    }
    const groupOrder: string[] = [];
    const groupData = new Map<string, ExactDatum[]>();

    for (const row of rows) {
      const catIdx = categoryIndex.get(asCategoryLabel(row[xIdx] ?? null));
      if (catIdx === undefined) continue;
      const groupName = asCategoryLabel(row[groupIdx] ?? null);
      let arr = groupData.get(groupName);
      if (!arr) {
        arr = categories.map(() => ({ value: null, exactText: null }));
        groupData.set(groupName, arr);
        groupOrder.push(groupName);
      }
      const parsedNum = parseDecimalForChart(row[primary.colIdx] ?? null);
      if (parsedNum) {
        arr[catIdx] = {
          value: parsedNum.numericValue,
          exactText: parsedNum.exactText,
        };
      }
    }

    for (const groupName of groupOrder) {
      seriesList.push({
        name: groupName,
        data: groupData.get(groupName)!,
      });
    }
  } else {
    for (const s of seriesMeta) {
      const arr: ExactDatum[] = categories.map(() => ({ value: null, exactText: null }));
      for (const row of rows) {
        const catIdx = categoryIndex.get(asCategoryLabel(row[xIdx] ?? null));
        if (catIdx === undefined) continue;
        const parsedNum = parseDecimalForChart(row[s.colIdx] ?? null);
        if (parsedNum) {
          arr[catIdx] = {
            value: parsedNum.numericValue,
            exactText: parsedNum.exactText,
          };
        }
      }
      seriesList.push({ name: s.label, data: arr });
    }
  }

  if (categories.length === 0 || seriesList.length === 0) {
    return {
      ok: false,
      reason: 'no_plottable_data',
      detail: 'No plottable rows available for chart',
    };
  }

  return {
    ok: true,
    chartType: block.chartType,
    warnings,
    option: {
      ...baseOption,
      legend: {
        type: 'scroll',
        top: 0,
      },
      grid: { left: 56, right: 20, top: 36, bottom: 36, containLabel: true },
      xAxis: {
        type: 'category',
        data: categories,
        boundaryGap: echartsType === 'bar',
      },
      yAxis: {
        type: 'value',
        name: block.valueLabel ?? block.unit ?? undefined,
      },
      series: seriesList.map((s) => ({
        name: s.name,
        type: echartsType,
        ...(isArea ? { areaStyle: { opacity: 0.2 }, smooth: false } : {}),
        ...(echartsType === 'bar' ? { barMaxWidth: 40 } : {}),
        data: s.data as unknown as Array<{ value: number | null }>,
      })),
    },
  };
}
