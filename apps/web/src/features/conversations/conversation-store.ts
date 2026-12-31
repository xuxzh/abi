import type { DataSourceScope, PendingSubmissionRecord, TaskReceipt } from '@abi/shared';
import { create } from 'zustand';
import { registerFeatureStoreResetter } from '@/stores/session-reset';
import {
  clearPendingSubmission,
  readPendingSubmission,
  writePendingSubmission,
} from './pending-recovery-storage';

export type ReceiptRecoveryOutcome =
  | 'idle'
  | 'checking'
  | 'network_error'
  | 'not_found'
  | 'accepted'
  | 'sealed';

export const NEW_CONVERSATION_KEY = '__new__';

export interface ConversationDraftState {
  readonly draft: string;
  readonly selectedModelId: string | null;
  readonly selectedSkillId: string | null;
  readonly dataSourceScope: DataSourceScope;
  readonly dataSourceScopeExplicit: boolean;
}

export const EMPTY_CONVERSATION_DRAFT: ConversationDraftState = {
  draft: '',
  selectedModelId: null,
  selectedSkillId: null,
  dataSourceScope: { mode: 'none' },
  dataSourceScopeExplicit: false,
};

interface ConversationStoreState {
  readonly draftsByKey: Readonly<Record<string, ConversationDraftState>>;
  readonly pendingNewCreationId: string | null;
  readonly pendingSubmission: PendingSubmissionRecord | null;
  readonly receiptOutcome: ReceiptRecoveryOutcome;
  readonly recoveredReceipt: TaskReceipt | null;
  readonly receiptErrorMessage: string | null;
  setDraft: (conversationKey: string, draft: string) => void;
  setSelectedModelId: (conversationKey: string, modelId: string | null) => void;
  setSelectedSkillId: (conversationKey: string, skillId: string | null) => void;
  setDataSourceScope: (conversationKey: string, scope: DataSourceScope) => void;
  ensurePendingNewCreationId: () => string;
  clearPendingNewCreationId: () => void;
  migrateDraft: (fromKey: string, toKey: string) => void;
  hydratePendingSubmission: (userId: string | null) => PendingSubmissionRecord | null;
  setPendingSubmission: (record: PendingSubmissionRecord) => void;
  setReceiptState: (state: {
    readonly outcome: ReceiptRecoveryOutcome;
    readonly receipt?: TaskReceipt | null;
    readonly errorMessage?: string | null;
  }) => void;
  clearPendingSubmissionState: () => void;
  reset: () => void;
}

function getDraftOrEmpty(
  draftsByKey: Readonly<Record<string, ConversationDraftState>>,
  key: string,
): ConversationDraftState {
  return draftsByKey[key] ?? EMPTY_CONVERSATION_DRAFT;
}

export const useConversationStore = create<ConversationStoreState>((set, get) => ({
  draftsByKey: {},
  pendingNewCreationId: null,
  pendingSubmission: null,
  receiptOutcome: 'idle',
  recoveredReceipt: null,
  receiptErrorMessage: null,

  setDraft: (conversationKey, draft) => {
    set((state) => ({
      draftsByKey: {
        ...state.draftsByKey,
        [conversationKey]: {
          ...getDraftOrEmpty(state.draftsByKey, conversationKey),
          draft,
        },
      },
    }));
  },

  setSelectedModelId: (conversationKey, selectedModelId) => {
    set((state) => ({
      draftsByKey: {
        ...state.draftsByKey,
        [conversationKey]: {
          ...getDraftOrEmpty(state.draftsByKey, conversationKey),
          selectedModelId,
        },
      },
    }));
  },

  setSelectedSkillId: (conversationKey, selectedSkillId) => {
    set((state) => ({
      draftsByKey: {
        ...state.draftsByKey,
        [conversationKey]: {
          ...getDraftOrEmpty(state.draftsByKey, conversationKey),
          selectedSkillId,
        },
      },
    }));
  },

  setDataSourceScope: (conversationKey, dataSourceScope) => {
    set((state) => ({
      draftsByKey: {
        ...state.draftsByKey,
        [conversationKey]: {
          ...getDraftOrEmpty(state.draftsByKey, conversationKey),
          dataSourceScope,
          dataSourceScopeExplicit: true,
        },
      },
    }));
  },

  ensurePendingNewCreationId: () => {
    const existing = get().pendingNewCreationId;
    if (existing) {
      return existing;
    }
    const next = crypto.randomUUID();
    set({ pendingNewCreationId: next });
    return next;
  },

  clearPendingNewCreationId: () => {
    set({ pendingNewCreationId: null });
  },

  migrateDraft: (fromKey, toKey) => {
    if (fromKey === toKey) return;
    set((state) => {
      const source = state.draftsByKey[fromKey];
      if (!source) return state;
      const next = { ...state.draftsByKey };
      next[toKey] = source;
      delete next[fromKey];
      return { draftsByKey: next };
    });
  },

  hydratePendingSubmission: (userId) => {
    const record = readPendingSubmission(userId);
    set({ pendingSubmission: record });
    return record;
  },

  setPendingSubmission: (record) => {
    writePendingSubmission(record);
    set({ pendingSubmission: record });
  },

  setReceiptState: ({ outcome, receipt, errorMessage }) => {
    const currentPending = get().pendingSubmission;
    if (receipt && currentPending && currentPending.clientRequestId === receipt.clientRequestId) {
      const updated: PendingSubmissionRecord = {
        ...currentPending,
        conversationId: receipt.conversationId,
        taskId: receipt.taskId,
      };
      writePendingSubmission(updated);
      set({
        pendingSubmission: updated,
        receiptOutcome: outcome,
        recoveredReceipt: receipt,
        receiptErrorMessage: errorMessage ?? null,
      });
      return;
    }
    set({
      receiptOutcome: outcome,
      ...(receipt !== undefined ? { recoveredReceipt: receipt } : {}),
      receiptErrorMessage: errorMessage ?? null,
    });
  },

  clearPendingSubmissionState: () => {
    clearPendingSubmission();
    set({
      pendingSubmission: null,
      receiptOutcome: 'idle',
      recoveredReceipt: null,
      receiptErrorMessage: null,
    });
  },

  reset: () => {
    clearPendingSubmission();
    set({
      draftsByKey: {},
      pendingNewCreationId: null,
      pendingSubmission: null,
      receiptOutcome: 'idle',
      recoveredReceipt: null,
      receiptErrorMessage: null,
    });
  },
}));

registerFeatureStoreResetter(() => {
  useConversationStore.getState().reset();
});
