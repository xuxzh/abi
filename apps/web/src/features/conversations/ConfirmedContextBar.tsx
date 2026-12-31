import type { ExplorationConfirmedContext } from '@abi/shared';
import { ChevronDown, ChevronUp, Info, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button } from '@/components/ui';

interface ConfirmedContextBarProps {
  readonly context: ExplorationConfirmedContext;
  readonly clearing?: boolean;
  readonly onClear: () => void;
}

export function countConfirmedContextItems(context: ExplorationConfirmedContext): number {
  let count = 0;
  count += context.appliedMetricCodes?.length ?? 0;
  if (context.preferredCurrency) count += 1;
  if (context.timeRangeNote) count += 1;
  count += context.notes?.length ?? 0;
  count += context.confirmedClarifications?.length ?? 0;
  return count;
}

export function ConfirmedContextBar({
  context,
  clearing = false,
  onClear,
}: ConfirmedContextBarProps) {
  const { t } = useTranslation('conversations');
  const [expanded, setExpanded] = useState(false);

  const count = countConfirmedContextItems(context);
  if (count === 0) {
    return null;
  }

  return (
    <div
      className="rounded-sm border border-border bg-muted/30 px-3 py-2 text-xs"
      data-testid="confirmed-context-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="inline-flex items-center gap-1.5 font-medium text-foreground hover:text-primary"
        >
          <Info className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{t('confirmedContextToggle', { count })}</span>
          {expanded ? (
            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
          disabled={clearing}
          onClick={onClear}
        >
          <Trash2 className="h-3 w-3" aria-hidden="true" />
          {clearing ? t('confirmedContextClearing') : t('confirmedContextClear')}
        </Button>
      </div>

      {expanded && (
        <div className="mt-2 space-y-1.5 border-t border-border pt-2 text-muted-foreground">
          {context.appliedMetricCodes && context.appliedMetricCodes.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-foreground">{t('confirmedContextMetrics')}:</span>
              {context.appliedMetricCodes.map((code) => (
                <Badge key={code} variant="secondary" className="font-mono text-[11px]">
                  {code}
                </Badge>
              ))}
            </div>
          )}

          {context.preferredCurrency && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-foreground">{t('confirmedContextCurrency')}:</span>
              <Badge variant="outline" className="font-mono text-[11px]">
                {context.preferredCurrency}
              </Badge>
            </div>
          )}

          {context.timeRangeNote && (
            <div>
              <span className="font-medium text-foreground">{t('confirmedContextTimeRange')}: </span>
              <span>{context.timeRangeNote}</span>
            </div>
          )}

          {context.notes && context.notes.length > 0 && (
            <div>
              <span className="font-medium text-foreground">{t('confirmedContextNotes')}:</span>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                {context.notes.map((note, idx) => (
                  <li key={idx}>{note}</li>
                ))}
              </ul>
            </div>
          )}

          {context.confirmedClarifications && context.confirmedClarifications.length > 0 && (
            <div>
              <span className="font-medium text-foreground">
                {t('confirmedContextClarifications')}:
              </span>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                {context.confirmedClarifications.map((item) => (
                  <li key={item.clarificationId}>{item.summary}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
