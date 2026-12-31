import type { AnalysisPresentation } from '@abi/shared';
import { X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui';
import { ExplorationPresentationCard } from './ExplorationPresentationCard';
import type {
  RenderPresentationActions,
  RenderTableActions,
} from './exploration-slots';

export const WORKSPACE_MIN_WIDTH = 360;
export const WORKSPACE_MAX_WIDTH = 900;
export const WORKSPACE_DEFAULT_WIDTH = 520;

function clampWorkspaceWidth(width: number): number {
  return Math.max(WORKSPACE_MIN_WIDTH, Math.min(WORKSPACE_MAX_WIDTH, Math.round(width)));
}

interface AnalysisWorkspacePanelProps {
  readonly presentations: readonly AnalysisPresentation[];
  readonly activePresentationId: string;
  readonly width: number;
  readonly onWidthChange: (nextWidth: number) => void;
  readonly onSelectPresentation: (presentationId: string) => void;
  readonly onClose: () => void;
  readonly renderPresentationActions?: RenderPresentationActions;
  readonly renderTableActions?: RenderTableActions;
}

/**
 * Resizable right-side analysis workspace docked beside the conversation stream (ADR 0005 Q8).
 * Designed as a reusable shell for M5 generated interactive pages.
 */
export function AnalysisWorkspacePanel({
  presentations,
  activePresentationId,
  width,
  onWidthChange,
  onSelectPresentation,
  onClose,
  renderPresentationActions,
  renderTableActions,
}: AnalysisWorkspacePanelProps) {
  const { t } = useTranslation('conversations');
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const activePresentation =
    presentations.find((p) => p.id === activePresentationId) ?? presentations[0] ?? null;

  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const deltaX = start.startX - event.clientX;
      onWidthChange(clampWorkspaceWidth(start.startWidth + deltaX));
    },
    [onWidthChange],
  );

  const handlePointerUp = useCallback(() => {
    dragStartRef.current = null;
    setDragging(false);
  }, []);

  useEffect(() => {
    if (!dragging) return;
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, [dragging, handlePointerMove, handlePointerUp]);

  if (!activePresentation) {
    return null;
  }

  return (
    <div className="flex shrink-0 items-stretch" data-testid="analysis-workspace-panel">
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('workspaceResizeLabel')}
        aria-valuemin={WORKSPACE_MIN_WIDTH}
        aria-valuemax={WORKSPACE_MAX_WIDTH}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={(event) => {
          dragStartRef.current = { startX: event.clientX, startWidth: width };
          setDragging(true);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') {
            event.preventDefault();
            onWidthChange(clampWorkspaceWidth(width + 32));
          } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            onWidthChange(clampWorkspaceWidth(width - 32));
          }
        }}
        className="flex w-2 cursor-col-resize items-center justify-center rounded-sm hover:bg-accent focus:outline-none focus:ring-1 focus:ring-ring"
      >
        <span className="h-10 w-0.5 rounded-full bg-border" aria-hidden="true" />
      </div>

      <aside
        aria-label={t('workspaceTitle')}
        style={{ width: `${width}px` }}
        className="flex max-h-full flex-col overflow-hidden rounded-sm border border-border bg-card"
      >
        <header className="flex items-center justify-between gap-2 border-b border-split px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-xs font-semibold text-foreground">{t('workspaceTitle')}</span>
            {presentations.length > 1 && (
              <select
                aria-label={t('workspaceSwitchPresentation')}
                value={activePresentation.id}
                onChange={(event) => onSelectPresentation(event.target.value)}
                className="h-7 max-w-[200px] truncate rounded-sm border border-border bg-background px-2 text-xs text-foreground"
              >
                {presentations.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t('workspaceCloseLabel')}
            className="h-7 w-7 p-0"
            onClick={onClose}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </header>

        <div className="flex-1 overflow-y-auto p-3">
          <ExplorationPresentationCard
            presentation={activePresentation}
            mode="workspace"
            renderPresentationActions={renderPresentationActions}
            renderTableActions={renderTableActions}
          />
        </div>
      </aside>
    </div>
  );
}
