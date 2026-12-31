import type {
  AnalysisChartBlock,
  ControlledQueryCellValue,
  ExplorationQueryResultMeta,
} from '@abi/shared';
import * as echarts from 'echarts';
import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert } from '@/components/ui';
import { buildSafeEChartsOption } from './echarts-whitelist-adapter';

interface ExplorationChartProps {
  readonly block: AnalysisChartBlock;
  readonly result: ExplorationQueryResultMeta;
  readonly rows: readonly (readonly ControlledQueryCellValue[])[];
  readonly height?: number;
}

/**
 * Renders a declarative S11 chart block through ECharts using the strict whitelist adapter.
 * Never accepts raw ECharts options, custom JS formatters, or raw HTML.
 */
export function ExplorationChart({
  block,
  result,
  rows,
  height = 280,
}: ExplorationChartProps) {
  const { t } = useTranslation('conversations');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  const adapted = useMemo(
    () => buildSafeEChartsOption(block, result, rows),
    [block, result, rows],
  );

  useEffect(() => {
    if (!adapted.ok) {
      return;
    }
    const el = containerRef.current;
    if (!el) return;

    // Skip canvas initialization in environments without a 2D context (e.g. jsdom).
    const probeCanvas = document.createElement('canvas');
    if (typeof probeCanvas.getContext !== 'function' || !probeCanvas.getContext('2d')) {
      return;
    }

    let chart: echarts.ECharts | null = null;
    try {
      chart = echarts.init(el, undefined, { renderer: 'canvas' });
      chartRef.current = chart;
      chart.setOption(adapted.option, { notMerge: true });
    } catch {
      return;
    }

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        chartRef.current?.resize();
      });
      resizeObserver.observe(el);
    }

    return () => {
      resizeObserver?.disconnect();
      chart?.dispose();
      chartRef.current = null;
    };
  }, [adapted]);

  if (!adapted.ok) {
    const messageKey =
      adapted.reason === 'no_plottable_data'
        ? 'chartNoPlottableData'
        : 'chartInvalidConfig';
    return (
      <Alert
        variant={adapted.reason === 'no_plottable_data' ? 'default' : 'destructive'}
        data-testid="exploration-chart-refused"
        data-refusal-reason={adapted.reason}
      >
        {t(messageKey)}
      </Alert>
    );
  }

  return (
    <div
      className="w-full overflow-hidden rounded-sm border border-border bg-background p-2"
      data-testid="exploration-chart"
      data-chart-type={adapted.chartType}
    >
      <div
        ref={containerRef}
        style={{ width: '100%', height: `${height}px` }}
        aria-label={block.title ?? t(`chartType_${adapted.chartType}`)}
        role="img"
      />
    </div>
  );
}
