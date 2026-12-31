import { create } from 'zustand';
import { registerFeatureStoreResetter } from '@/stores/session-reset';

export const NEW_CONVERSATION_KEY = '__new__';

export interface ConversationDraftState {
  readonly draft: string;
  readonly selectedModelId: string | null;
  readonly selectedSkillId: string | null;
}

export const EMPTY_CONVERSATION_DRAFT: ConversationDraftState = {
  draft: '',
  selectedModelId: null,
  selectedSkillId: null,
};

interface ConversationStoreState {
  readonly draftsByKey: Readonly<Record<string, ConversationDraftState>>;
  readonly pendingNewCreationId: string | null;
  setDraft: (conversationKey: string, draft: string) => void;
  setSelectedModelId: (conversationKey: string, modelId: string | null) => void;
  setSelectedSkillId: (conversationKey: string, skillId: string | null) => void;
  ensurePendingNewCreationId: () => string;
  clearPendingNewCreationId: () => void;
  migrateDraft: (fromKey: string, toKey: string) => void;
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

  reset: () => {
    set({
      draftsByKey: {},
      pendingNewCreationId: null,
    });
  },
}));

registerFeatureStoreResetter(() => {
  useConversationStore.getState().reset();
});
