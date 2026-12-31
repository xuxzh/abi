import type { ExplorationClarification, SubmitClarificationResponse } from '@abi/shared';
import { HelpCircle } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Input, Label } from '@/components/ui';
import { cn } from '@/lib/cn';

interface ExplorationClarificationCardProps {
  readonly clarification: ExplorationClarification;
  readonly disabled?: boolean;
  readonly submitting?: boolean;
  readonly onSubmit: (
    payload: SubmitClarificationResponse,
    displayText: string,
  ) => void;
  readonly onSkip: () => void;
}

export function ExplorationClarificationCard({
  clarification,
  disabled = false,
  submitting = false,
  onSubmit,
  onSkip,
}: ExplorationClarificationCardProps) {
  const { t } = useTranslation('conversations');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [freeText, setFreeText] = useState('');

  const isOpen = clarification.status === 'open';
  const hasSelection = selectedIds.length > 0;
  const trimmedFreeText = freeText.trim();
  const canSubmit = isOpen && !disabled && !submitting && (hasSelection || trimmedFreeText.length > 0);

  function toggleOption(optionId: string) {
    setSelectedIds((prev) =>
      prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId],
    );
  }

  function handleSubmit() {
    if (!canSubmit) return;
    const labels = clarification.options
      .filter((opt) => selectedIds.includes(opt.id))
      .map((opt) => opt.label);
    const parts: string[] = [];
    if (labels.length > 0) parts.push(labels.join(', '));
    if (trimmedFreeText.length > 0) parts.push(trimmedFreeText);
    const displayText = `${t('clarificationResponseSummaryPrefix')}${parts.join(' · ')}`;

    onSubmit(
      {
        clarificationId: clarification.id,
        ...(selectedIds.length > 0 ? { selectedOptionIds: selectedIds } : {}),
        ...(trimmedFreeText.length > 0 ? { freeText: trimmedFreeText } : {}),
      },
      displayText,
    );
  }

  const statusLabel =
    clarification.status === 'open'
      ? t('clarificationStatusOpen')
      : clarification.status === 'answered'
        ? t('clarificationStatusAnswered')
        : clarification.status === 'superseded'
          ? t('clarificationStatusSuperseded')
          : t('clarificationStatusDismissed');

  return (
    <div
      className={cn(
        'space-y-3 rounded-sm border px-4 py-3',
        isOpen ? 'border-primary/40 bg-primary/5' : 'border-border bg-muted/20',
      )}
      data-testid="exploration-clarification-card"
      data-clarification-status={clarification.status}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2">
          <HelpCircle
            className={cn('mt-0.5 h-4 w-4 shrink-0', isOpen ? 'text-primary' : 'text-muted-foreground')}
            aria-hidden="true"
          />
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{t('clarificationTitle')}</p>
            <p className="text-sm font-medium text-foreground">{clarification.question}</p>
            {clarification.contextSummary && (
              <p className="text-xs text-muted-foreground">{clarification.contextSummary}</p>
            )}
          </div>
        </div>
        <Badge variant={isOpen ? 'default' : 'secondary'}>{statusLabel}</Badge>
      </div>

      {clarification.ambiguityTags.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {clarification.ambiguityTags.map((tag) => (
            <Badge key={tag} variant="outline" className="text-[11px]">
              {tag}
            </Badge>
          ))}
        </div>
      )}

      {isOpen ? (
        <div className="space-y-3">
          {clarification.options.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">{t('clarificationSelectHint')}</p>
              <div className="flex flex-wrap gap-2">
                {clarification.options.map((opt) => {
                  const selected = selectedIds.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={disabled || submitting}
                      aria-pressed={selected}
                      onClick={() => toggleOption(opt.id)}
                      className={cn(
                        'rounded-sm border px-3 py-1.5 text-left text-xs transition-colors',
                        selected
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border bg-background text-foreground hover:bg-accent',
                      )}
                    >
                      <span className="font-medium">{opt.label}</span>
                      {opt.description && (
                        <span
                          className={cn(
                            'mt-0.5 block text-[11px]',
                            selected ? 'text-primary-foreground/80' : 'text-muted-foreground',
                          )}
                        >
                          {opt.description}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {clarification.allowFreeText && (
            <div className="space-y-1">
              <Label htmlFor={`clarification-free-text-${clarification.id}`} className="sr-only">
                {t('clarificationFreeTextPlaceholder')}
              </Label>
              <Input
                id={`clarification-free-text-${clarification.id}`}
                value={freeText}
                maxLength={1000}
                disabled={disabled || submitting}
                onChange={(event) => setFreeText(event.target.value)}
                placeholder={t('clarificationFreeTextPlaceholder')}
                className="text-xs"
              />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={!canSubmit} onClick={handleSubmit}>
              {submitting ? t('clarificationSubmittingButton') : t('clarificationSubmitButton')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={submitting}
              onClick={onSkip}
            >
              {t('clarificationSkipButton')}
            </Button>
          </div>
        </div>
      ) : (
        clarification.responsePayload && (
          <div className="border-t border-border pt-2 text-xs text-muted-foreground">
            <span>{t('clarificationResponseSummaryPrefix')}</span>
            {clarification.responsePayload.selectedOptionIds &&
              clarification.responsePayload.selectedOptionIds.length > 0 && (
                <span>
                  {clarification.responsePayload.selectedOptionIds
                    .map(
                      (id) =>
                        clarification.options.find((opt) => opt.id === id)?.label ?? id,
                    )
                    .join(', ')}
                </span>
              )}
            {clarification.responsePayload.selectedOptionIds?.length &&
            clarification.responsePayload.freeText
              ? ' · '
              : null}
            {clarification.responsePayload.freeText && (
              <span>{clarification.responsePayload.freeText}</span>
            )}
          </div>
        )
      )}
    </div>
  );
}
