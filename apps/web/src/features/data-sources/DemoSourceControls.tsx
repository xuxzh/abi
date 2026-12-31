import type {
  DemoSourceProvisionResponse,
  DemoSourceRemoveResponse,
} from '@abi/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { DatabaseZap, RotateCcw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Alert, Button } from '@/components/ui';
import { ApiClientError } from '@/lib/http';
import {
  DATA_SOURCES_QUERY_KEY,
  provisionDemoSource,
  removeDemoSource,
} from './data-sources-api';

export type DemoPendingConfirm = 'rebuild' | 'remove' | null;

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface DemoSourceButtonsProps {
  readonly hasDemoSource: boolean;
  readonly isPending: boolean;
  readonly onEnable: () => void;
  readonly onRequestConfirm: (mode: 'rebuild' | 'remove') => void;
}

export function DemoSourceButtons({
  hasDemoSource,
  isPending,
  onEnable,
  onRequestConfirm,
}: DemoSourceButtonsProps) {
  const { t } = useTranslation(['dataSources']);

  if (!hasDemoSource) {
    return (
      <Button type="button" variant="secondary" size="sm" disabled={isPending} onClick={onEnable}>
        <DatabaseZap className="h-3.5 w-3.5" aria-hidden="true" />
        {isPending ? t('dataSources:demoWorking') : t('dataSources:demoEnableButton')}
      </Button>
    );
  }

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={isPending}
        onClick={() => onRequestConfirm('rebuild')}
      >
        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
        {t('dataSources:demoRebuildButton')}
      </Button>
      <Button
        type="button"
        variant="destructive"
        size="sm"
        disabled={isPending}
        onClick={() => onRequestConfirm('remove')}
      >
        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        {t('dataSources:demoRemoveButton')}
      </Button>
    </>
  );
}

export interface DemoSourceConfirmBannerProps {
  readonly mode: DemoPendingConfirm;
  readonly isPending: boolean;
  readonly onCancel: () => void;
  readonly onConfirmRebuild: () => void;
  readonly onConfirmRemove: () => void;
}

export function DemoSourceConfirmBanner({
  mode,
  isPending,
  onCancel,
  onConfirmRebuild,
  onConfirmRemove,
}: DemoSourceConfirmBannerProps) {
  const { t } = useTranslation(['dataSources', 'common']);
  if (!mode) return null;

  const isRemove = mode === 'remove';
  return (
    <Alert variant={isRemove ? 'destructive' : 'default'} className="space-y-3">
      <p className="text-xs">
        {isRemove
          ? t('dataSources:demoRemoveConfirmMessage')
          : t('dataSources:demoRebuildConfirmMessage')}
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" size="sm" disabled={isPending} onClick={onCancel}>
          {t('common:cancel')}
        </Button>
        <Button
          type="button"
          variant={isRemove ? 'destructive' : 'default'}
          size="sm"
          disabled={isPending}
          onClick={isRemove ? onConfirmRemove : onConfirmRebuild}
        >
          {isPending
            ? t('dataSources:demoWorking')
            : isRemove
              ? t('dataSources:demoRemoveConfirmButton')
              : t('dataSources:demoRebuildConfirmButton')}
        </Button>
      </div>
    </Alert>
  );
}

export function useDemoSourceMutations(callbacks: {
  onProvisionSuccess: (res: DemoSourceProvisionResponse) => void;
  onRemoveSuccess: (res: DemoSourceRemoveResponse) => void;
  onError: (message: string) => void;
}) {
  const queryClient = useQueryClient();

  const provisionMutation = useMutation({
    mutationFn: () => provisionDemoSource(),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: DATA_SOURCES_QUERY_KEY });
      callbacks.onProvisionSuccess(res);
    },
    onError: (err) => {
      callbacks.onError(extractErrorMessage(err));
    },
  });

  const removeMutation = useMutation({
    mutationFn: () => removeDemoSource(),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: DATA_SOURCES_QUERY_KEY });
      callbacks.onRemoveSuccess(res);
    },
    onError: (err) => {
      callbacks.onError(extractErrorMessage(err));
    },
  });

  return {
    provisionMutation,
    removeMutation,
    isPending: provisionMutation.isPending || removeMutation.isPending,
  };
}
