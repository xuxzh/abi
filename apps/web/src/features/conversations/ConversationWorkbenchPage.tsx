import {
  CONVERSATION_TITLE_MAX_LENGTH,
  isActiveTaskStatus,
  isSameModelRecipient,
  isTerminalTaskStatus,
  type AnalysisPresentation,
  type AvailableModelItem,
  type ConfirmedRecipient,
  type DataSourceScope,
  type ExplorationClarification,
  type SubmitClarificationResponse,
  type TaskAction,
  type TaskSummaryItem,
} from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Check, Copy, MessageSquarePlus, Pencil, Play, RotateCw, Send, Square, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from '@/components/ui';
import {
  AVAILABLE_MODELS_QUERY_KEY,
  fetchAvailableModels,
} from '@/features/models/models-api';
import { cn } from '@/lib/cn';
import { StaleSessionError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { AnalysisWorkspacePanel, WORKSPACE_DEFAULT_WIDTH } from './AnalysisWorkspacePanel';
import { ConfirmedContextBar } from './ConfirmedContextBar';
import { DataSourceScopeSelector } from './DataSourceScopeSelector';
import { ExplorationClarificationCard } from './ExplorationClarificationCard';
import { ExplorationPresentationCard } from './ExplorationPresentationCard';
import { SafeMarkdown } from './SafeMarkdown';
import {
  EMPTY_CONVERSATION_DRAFT,
  NEW_CONVERSATION_KEY,
  useConversationStore,
} from './conversation-store';
import {
  CONVERSATIONS_QUERY_KEY,
  DEFAULT_RECENT_CONVERSATIONS_QUERY,
  SKILLS_QUERY_KEY,
  cancelConversationTask,
  conversationDetailQueryKey,
  conversationMessagesQueryKey,
  conversationsListQueryKey,
  createConversation,
  fetchConversationDetail,
  fetchConversationMessages,
  fetchConversations,
  fetchSkills,
  fetchTaskSnapshot,
  lookupTaskReceipt,
  renameConversation,
  sealTaskRequest,
  submitConversationTask,
  submitTask,
  syncConversationIntoCaches,
} from './conversations-api';
import {
  EXPLORATION_SOURCES_QUERY_KEY,
  clearConfirmedContext,
  dismissClarification,
  confirmedContextQueryKey,
  explorationSummaryQueryKey,
  fetchAuthorizedExplorationSources,
  fetchConversationExploration,
} from './exploration-api';
import type {
  RenderPresentationActions,
  RenderTableActions,
} from './exploration-slots';
import { subscribeToTaskEvents, type TaskSseSubscriptionHandle } from './task-sse-client';

interface ConversationWorkbenchPageProps {
  readonly conversationId?: string;
  readonly renderPresentationActions?: RenderPresentationActions;
  readonly renderTableActions?: RenderTableActions;
}

function resolveTaskErrorKey(errorMessageKey: string | null): string {
  switch (errorMessageKey) {
    case 'task.contextWindowExceeded':
      return 'conversations:errorContextWindowExceeded';
    case 'task.budgetExceeded':
      return 'conversations:errorBudgetExceeded';
    case 'task.timeout':
    case 'task.requestTimeout':
    case 'task.idleTimeout':
      return 'conversations:errorTimeout';
    case 'task.modelAccessRevoked':
      return 'conversations:errorModelAccessRevoked';
    case 'task.configChanged':
      return 'conversations:errorConfigChanged';
    case 'task.upstreamAuthFailed':
      return 'conversations:errorUpstreamAuthFailed';
    case 'task.upstreamRateLimited':
      return 'conversations:errorUpstreamRateLimited';
    default:
      return 'conversations:errorExecutionFailed';
  }
}

function CopyAnswerButton({ text }: { readonly text: string }) {
  const { t } = useTranslation('conversations');
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={t('copyAnswer')}
      className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      {copied ? (
        <>
          <Check className="h-3 w-3" aria-hidden="true" />
          <span>{t('copied')}</span>
        </>
      ) : (
        <>
          <Copy className="h-3 w-3" aria-hidden="true" />
          <span>{t('copyAnswer')}</span>
        </>
      )}
    </button>
  );
}

export function ConversationWorkbenchPage({
  conversationId,
  renderPresentationActions,
  renderTableActions,
}: ConversationWorkbenchPageProps) {
  const { t } = useTranslation(['conversations', 'common']);
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const activeKey = conversationId ?? NEW_CONVERSATION_KEY;
  const draftState = useConversationStore(
    (state) => state.draftsByKey[activeKey] ?? EMPTY_CONVERSATION_DRAFT,
  );
  const setDraft = useConversationStore((state) => state.setDraft);
  const setSelectedModelId = useConversationStore((state) => state.setSelectedModelId);
  const setSelectedSkillId = useConversationStore((state) => state.setSelectedSkillId);
  const setDataSourceScope = useConversationStore((state) => state.setDataSourceScope);
  const ensurePendingNewCreationId = useConversationStore(
    (state) => state.ensurePendingNewCreationId,
  );
  const clearPendingNewCreationId = useConversationStore(
    (state) => state.clearPendingNewCreationId,
  );
  const migrateDraft = useConversationStore((state) => state.migrateDraft);
  const pendingNewCreationId = useConversationStore((state) => state.pendingNewCreationId);
  const pendingSubmission = useConversationStore((state) => state.pendingSubmission);
  const receiptOutcome = useConversationStore((state) => state.receiptOutcome);
  const recoveredReceipt = useConversationStore((state) => state.recoveredReceipt);
  const receiptErrorMessage = useConversationStore((state) => state.receiptErrorMessage);
  const hydratePendingSubmission = useConversationStore((state) => state.hydratePendingSubmission);
  const setReceiptState = useConversationStore((state) => state.setReceiptState);
  const clearPendingSubmissionState = useConversationStore(
    (state) => state.clearPendingSubmissionState,
  );
  const currentUserId = useAuthStore((state) => state.user?.id ?? null);
  const canUseDataSources = useAuthStore((state) =>
    Boolean(state.user?.permissions.includes('data_source.use')),
  );

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [sealLostError, setSealLostError] = useState(false);
  const [pendingSwitchModel, setPendingSwitchModel] = useState<AvailableModelItem | null>(null);
  const [confirmedSwitch, setConfirmedSwitch] = useState<{
    readonly modelId: string;
    readonly historyMode: 'include_history' | 'current_turn_only';
    readonly confirmedRecipient: ConfirmedRecipient;
  } | null>(null);
  const [pendingTaskAction, setPendingTaskAction] = useState<{
    readonly action: Exclude<TaskAction, 'send'>;
    readonly relatedTaskId: string;
    readonly content: string;
  } | null>(null);
  const [expandedPresentationId, setExpandedPresentationId] = useState<string | null>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState<number>(WORKSPACE_DEFAULT_WIDTH);
  const [dismissedClarificationIds, setDismissedClarificationIds] = useState<Set<string>>(
    () => new Set(),
  );
  const draftInputRef = useRef<HTMLTextAreaElement | null>(null);

  // Hydrate strict ID-only recovery metadata from sessionStorage for the active user.
  useEffect(() => {
    hydratePendingSubmission(currentUserId);
  }, [currentUserId, hydratePendingSubmission]);

  // Reset inline rename editor, switch confirmation, and workspace drawer on conversation change.
  useEffect(() => {
    setEditingTitle(false);
    setTitleInput('');
    setActionError(null);
    setSealLostError(false);
    setPendingSwitchModel(null);
    setConfirmedSwitch(null);
    setPendingTaskAction(null);
    setExpandedPresentationId(null);
    setDismissedClarificationIds(new Set());
  }, [conversationId]);

  const listQuery = useQuery({
    queryKey: conversationsListQueryKey(DEFAULT_RECENT_CONVERSATIONS_QUERY),
    queryFn: ({ signal }) => fetchConversations(DEFAULT_RECENT_CONVERSATIONS_QUERY, signal),
    retry: false,
  });

  const availableModelsQuery = useQuery({
    queryKey: AVAILABLE_MODELS_QUERY_KEY,
    queryFn: ({ signal }) => fetchAvailableModels(signal),
    retry: false,
  });

  const skillsQuery = useQuery({
    queryKey: SKILLS_QUERY_KEY,
    queryFn: ({ signal }) => fetchSkills(signal),
    retry: false,
  });

  const authorizedSourcesQuery = useQuery({
    queryKey: EXPLORATION_SOURCES_QUERY_KEY,
    queryFn: ({ signal }) => fetchAuthorizedExplorationSources(signal),
    enabled: canUseDataSources,
    retry: false,
  });

  const explorationQuery = useQuery({
    queryKey: conversationId
      ? explorationSummaryQueryKey(conversationId)
      : ['conversations', 'exploration', 'none'],
    queryFn: ({ signal }) => fetchConversationExploration(conversationId!, signal),
    enabled: Boolean(conversationId),
    retry: false,
  });

  const detailQuery = useQuery({
    queryKey: conversationId
      ? conversationDetailQueryKey(conversationId)
      : [...CONVERSATIONS_QUERY_KEY, 'detail', 'none'],
    queryFn: ({ signal }) => fetchConversationDetail(conversationId!, signal),
    enabled: Boolean(conversationId),
    retry: false,
  });

  const [streamingState, setStreamingState] = useState<{
    readonly taskId: string;
    readonly text: string;
    readonly pollingFallback: boolean;
    readonly explorationStatus: string | null;
  } | null>(null);
  const sessionGeneration = useAuthStore((s) => s.sessionGeneration);

  const messagesQuery = useQuery({
    queryKey: conversationId
      ? conversationMessagesQueryKey(conversationId)
      : [...CONVERSATIONS_QUERY_KEY, 'messages', 'none'],
    queryFn: ({ signal }) => fetchConversationMessages(conversationId!, signal),
    enabled: Boolean(conversationId),
    retry: false,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      const active = data.tasks.find((task) => isActiveTaskStatus(task.status));
      if (!active) return false;
      // Only fall back to REST polling if SSE failed repeatedly (ADR 0004 Q34).
      return streamingState?.taskId === active.id && streamingState.pollingFallback ? 5000 : false;
    },
  });

  const activeConversation =
    conversationId && detailQuery.data && detailQuery.data.id === conversationId
      ? detailQuery.data
      : null;

  const authorizedSources = useMemo(
    () => authorizedSourcesQuery.data ?? [],
    [authorizedSourcesQuery.data],
  );

  const explorationSummary =
    conversationId && explorationQuery.data?.conversationId === conversationId
      ? explorationQuery.data
      : null;

  const effectiveDataSourceScope: DataSourceScope = useMemo(() => {
    if (draftState.dataSourceScopeExplicit) {
      return draftState.dataSourceScope;
    }
    if (explorationSummary) {
      if (
        explorationSummary.activeDataSourceMode === 'single' &&
        explorationSummary.activeDataSourceId
      ) {
        return { mode: 'single', dataSourceId: explorationSummary.activeDataSourceId };
      }
      if (explorationSummary.activeDataSourceMode === 'authorized_all') {
        return { mode: 'authorized_all' };
      }
    }
    return { mode: 'none' };
  }, [draftState.dataSourceScopeExplicit, draftState.dataSourceScope, explorationSummary]);

  const presentationsByTaskId = useMemo(() => {
    const map = new Map<string, AnalysisPresentation[]>();
    for (const pres of explorationSummary?.presentations ?? []) {
      const list = map.get(pres.taskId) ?? [];
      list.push(pres);
      map.set(pres.taskId, list);
    }
    return map;
  }, [explorationSummary?.presentations]);

  const clarificationsByTaskId = useMemo(() => {
    const map = new Map<string, ExplorationClarification[]>();
    for (const clar of explorationSummary?.clarifications ?? []) {
      const list = map.get(clar.taskId) ?? [];
      list.push(clar);
      map.set(clar.taskId, list);
    }
    return map;
  }, [explorationSummary?.clarifications]);

  const allPresentations = useMemo(
    () => explorationSummary?.presentations ?? [],
    [explorationSummary?.presentations],
  );

  const taskIdsWithAssistantMessage = useMemo(() => {
    const set = new Set<string>();
    for (const msg of messagesQuery.data?.messages ?? []) {
      if (msg.role === 'assistant') set.add(msg.taskId);
    }
    return set;
  }, [messagesQuery.data?.messages]);

  const orphanPresentations = useMemo(
    () => allPresentations.filter((p) => !taskIdsWithAssistantMessage.has(p.taskId)),
    [allPresentations, taskIdsWithAssistantMessage],
  );

  const orphanClarifications = useMemo(
    () =>
      (explorationSummary?.clarifications ?? []).filter(
        (c) => !taskIdsWithAssistantMessage.has(c.taskId),
      ),
    [explorationSummary?.clarifications, taskIdsWithAssistantMessage],
  );

  const taskById = useMemo(() => {
    const map = new Map<string, TaskSummaryItem>();
    for (const task of messagesQuery.data?.tasks ?? []) {
      map.set(task.id, task);
    }
    return map;
  }, [messagesQuery.data?.tasks]);

  const userMessageContentByTaskId = useMemo(() => {
    const map = new Map<string, string>();
    for (const msg of messagesQuery.data?.messages ?? []) {
      if (msg.role === 'user') {
        map.set(msg.taskId, msg.content);
      }
    }
    return map;
  }, [messagesQuery.data?.messages]);

  const activeTask = useMemo(
    () => (messagesQuery.data?.tasks ?? []).find((task) => isActiveTaskStatus(task.status)) ?? null,
    [messagesQuery.data?.tasks],
  );
  const activeTaskId = activeTask?.id ?? null;
  const hasActiveTask = Boolean(activeTask);

  const sseSubscriptionRef = useRef<TaskSseSubscriptionHandle | null>(null);
  const messagesDataRef = useRef(messagesQuery.data);
  messagesDataRef.current = messagesQuery.data;

  useEffect(() => {
    if (!conversationId || !activeTaskId) {
      sseSubscriptionRef.current = null;
      setStreamingState(null);
      return;
    }

    const expectedGen = useAuthStore.getState().sessionGeneration;
    let disposed = false;

    // Seed from any persisted snapshot already loaded (e.g. after refresh or switching back)
    // so we never discard already-saved text or skip events before coveredEventSeq.
    const existingAssistant = messagesDataRef.current?.messages.find(
      (msg) => msg.taskId === activeTaskId && msg.role === 'assistant' && msg.status !== 'hidden',
    );
    const initialText = existingAssistant?.content ?? '';
    const initialLastSeq = existingAssistant?.coveredEventSeq ?? 0;

    setStreamingState({
      taskId: activeTaskId,
      text: initialText,
      pollingFallback: false,
      explorationStatus: null,
    });

    const sub = subscribeToTaskEvents({
      conversationId,
      taskId: activeTaskId,
      initialLastSeq,
      onEvent: (event) => {
        if (disposed || useAuthStore.getState().sessionGeneration !== expectedGen) {
          return;
        }
        if (event.event === 'message.delta') {
          setStreamingState((prev) => {
            if (!prev || prev.taskId !== activeTaskId) {
              return {
                taskId: activeTaskId,
                text: event.payload.delta,
                pollingFallback: false,
                explorationStatus: null,
              };
            }
            return { ...prev, text: prev.text + event.payload.delta, pollingFallback: false };
          });
        } else if (event.event === 'exploration.query_executed') {
          setStreamingState((prev) =>
            prev && prev.taskId === activeTaskId
              ? {
                  ...prev,
                  explorationStatus: t('conversations:explorationStatusQueryExecuted', {
                    rows: event.payload.rowCount,
                    ms: event.payload.durationMs,
                  }),
                }
              : prev,
          );
          void queryClient.invalidateQueries({
            queryKey: explorationSummaryQueryKey(conversationId),
          });
        } else if (event.event === 'exploration.presentation_ready') {
          setStreamingState((prev) =>
            prev && prev.taskId === activeTaskId
              ? {
                  ...prev,
                  explorationStatus: t('conversations:explorationStatusPresentationReady', {
                    title: event.payload.title,
                  }),
                }
              : prev,
          );
          void queryClient.invalidateQueries({
            queryKey: explorationSummaryQueryKey(conversationId),
          });
        } else if (event.event === 'exploration.clarification_requested') {
          setStreamingState((prev) =>
            prev && prev.taskId === activeTaskId
              ? {
                  ...prev,
                  explorationStatus: t('conversations:explorationStatusClarificationRequested'),
                }
              : prev,
          );
          void queryClient.invalidateQueries({
            queryKey: explorationSummaryQueryKey(conversationId),
          });
        }
      },
      onSnapshotRequired: async () => {
        if (disposed || useAuthStore.getState().sessionGeneration !== expectedGen) {
          return null;
        }
        try {
          const snapshot = await fetchTaskSnapshot(conversationId, activeTaskId);
          if (disposed || useAuthStore.getState().sessionGeneration !== expectedGen) {
            return null;
          }
          const hiddenBySecurity =
            snapshot.terminationCategory === 'security' || snapshot.message?.status === 'hidden';
          if (hiddenBySecurity || isTerminalTaskStatus(snapshot.status)) {
            setStreamingState(null);
            void queryClient.invalidateQueries({
              queryKey: conversationMessagesQueryKey(conversationId),
            });
            void queryClient.invalidateQueries({
              queryKey: explorationSummaryQueryKey(conversationId),
            });
            return {
              coveredEventSeq: snapshot.coveredEventSeq,
              terminal: true,
            };
          }
          setStreamingState({
            taskId: activeTaskId,
            text: snapshot.message?.content ?? '',
            pollingFallback: false,
            explorationStatus: null,
          });
          return {
            coveredEventSeq: snapshot.coveredEventSeq,
            terminal: false,
          };
        } catch {
          return null;
        }
      },
      onTerminal: () => {
        if (disposed || useAuthStore.getState().sessionGeneration !== expectedGen) {
          return;
        }
        setStreamingState(null);
        void queryClient.invalidateQueries({
          queryKey: conversationMessagesQueryKey(conversationId),
        });
        void queryClient.invalidateQueries({
          queryKey: explorationSummaryQueryKey(conversationId),
        });
        void queryClient.invalidateQueries({
          queryKey: confirmedContextQueryKey(conversationId),
        });
      },
      onSecurityTerminated: () => {
        if (disposed || useAuthStore.getState().sessionGeneration !== expectedGen) {
          return;
        }
        setStreamingState(null);
        void queryClient.invalidateQueries({
          queryKey: conversationMessagesQueryKey(conversationId),
        });
        void queryClient.invalidateQueries({
          queryKey: explorationSummaryQueryKey(conversationId),
        });
      },
      onForbidden: () => {
        if (disposed || useAuthStore.getState().sessionGeneration !== expectedGen) {
          return;
        }
        setStreamingState(null);
        void queryClient.invalidateQueries({ queryKey: ['nav-capabilities'] });
      },
      onNotFound: () => {
        if (disposed || useAuthStore.getState().sessionGeneration !== expectedGen) {
          return;
        }
        setStreamingState(null);
        void queryClient.invalidateQueries({
          queryKey: conversationDetailQueryKey(conversationId),
        });
        void queryClient.invalidateQueries({
          queryKey: conversationMessagesQueryKey(conversationId),
        });
      },
      onPollingFallback: () => {
        if (disposed || useAuthStore.getState().sessionGeneration !== expectedGen) {
          return;
        }
        setStreamingState((prev) =>
          prev && prev.taskId === activeTaskId ? { ...prev, pollingFallback: true } : prev,
        );
      },
      onReconcile: () => {
        if (disposed || useAuthStore.getState().sessionGeneration !== expectedGen) {
          return;
        }
        void queryClient.invalidateQueries({
          queryKey: conversationMessagesQueryKey(conversationId),
        });
        void queryClient.invalidateQueries({
          queryKey: explorationSummaryQueryKey(conversationId),
        });
      },
    });
    sseSubscriptionRef.current = sub;

    return () => {
      disposed = true;
      sub.close();
      if (sseSubscriptionRef.current === sub) {
        sseSubscriptionRef.current = null;
      }
    };
  }, [conversationId, activeTaskId, queryClient, sessionGeneration, t]);

  const createMutation = useMutation({
    mutationFn: async (variables: {
      readonly clientCreationId: string;
      readonly sessionGeneration: number;
      readonly title?: string;
    }) => {
      return createConversation({
        clientCreationId: variables.clientCreationId,
        ...(variables.title ? { title: variables.title } : {}),
      });
    },
    onSuccess: (result, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      setActionError(null);
      syncConversationIntoCaches(queryClient, result.conversation);
      migrateDraft(NEW_CONVERSATION_KEY, result.conversation.id);
      clearPendingNewCreationId();
      void queryClient.invalidateQueries({ queryKey: [...CONVERSATIONS_QUERY_KEY, 'list'] });
      void navigate({
        to: '/workspace/$conversationId',
        params: { conversationId: result.conversation.id },
        replace: true,
      });
    },
    onError: (error, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      setActionError(error instanceof Error ? error.message : String(error));
    },
  });

  const sendMutation = useMutation({
    mutationFn: async (variables: {
      readonly targetConversationId?: string;
      readonly action?: TaskAction;
      readonly relatedTaskId?: string | null;
      readonly content: string;
      readonly modelId: string | null;
      readonly skillId: string | null;
      readonly historyMode?: 'include_history' | 'current_turn_only';
      readonly confirmedRecipient?: ConfirmedRecipient | null;
      readonly dataSourceScope?: DataSourceScope;
      readonly clarificationResponse?: SubmitClarificationResponse;
      readonly clientCreationId?: string;
      readonly clientRequestId: string;
      readonly sessionGeneration: number;
    }) => {
      let convId = variables.targetConversationId;
      let createdConversation = null;
      if (!convId) {
        const created = await createConversation({
          clientCreationId: variables.clientCreationId ?? crypto.randomUUID(),
          title: variables.content.trim().slice(0, 60),
        });
        convId = created.conversation.id;
        createdConversation = created.conversation;
      }

      const submitted = await submitTask(convId, {
        clientRequestId: variables.clientRequestId,
        action: variables.action ?? 'send',
        content: variables.content,
        ...(variables.relatedTaskId ? { relatedTaskId: variables.relatedTaskId } : {}),
        ...(variables.modelId ? { modelId: variables.modelId } : {}),
        ...(variables.skillId ? { skillId: variables.skillId } : {}),
        ...(variables.historyMode ? { historyMode: variables.historyMode } : {}),
        ...(variables.confirmedRecipient
          ? { confirmedRecipient: variables.confirmedRecipient }
          : {}),
        ...(variables.dataSourceScope ? { dataSourceScope: variables.dataSourceScope } : {}),
        ...(variables.clarificationResponse
          ? { clarificationResponse: variables.clarificationResponse }
          : {}),
      });

      return { convId, createdConversation, submitted };
    },
    onSuccess: (result, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      setActionError(null);
      setPendingSwitchModel(null);
      setConfirmedSwitch(null);
      setPendingTaskAction(null);
      if (result.createdConversation) {
        syncConversationIntoCaches(queryClient, result.createdConversation);
        clearPendingNewCreationId();
        setDraft(NEW_CONVERSATION_KEY, '');
        setDraft(result.convId, '');
        if (variables.dataSourceScope) {
          setDataSourceScope(result.convId, variables.dataSourceScope);
        }
        void queryClient.invalidateQueries({ queryKey: [...CONVERSATIONS_QUERY_KEY, 'list'] });
        void navigate({
          to: '/workspace/$conversationId',
          params: { conversationId: result.convId },
          replace: true,
        });
      } else if ((variables.action ?? 'send') === 'send' && !variables.clarificationResponse) {
        setDraft(result.convId, '');
      }
      void queryClient.invalidateQueries({
        queryKey: conversationMessagesQueryKey(result.convId),
      });
      void queryClient.invalidateQueries({
        queryKey: explorationSummaryQueryKey(result.convId),
      });
      if (variables.historyMode === 'current_turn_only' || variables.clarificationResponse) {
        void queryClient.invalidateQueries({
          queryKey: confirmedContextQueryKey(result.convId),
        });
      }
    },
    onError: (error, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      setActionError(error instanceof Error ? error.message : String(error));
    },
  });

  const cancelTaskMutation = useMutation({
    mutationFn: async (variables: {
      readonly conversationId: string;
      readonly taskId: string;
      readonly sessionGeneration: number;
    }) => {
      return cancelConversationTask(variables.conversationId, variables.taskId);
    },
    onSuccess: (_, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      void queryClient.invalidateQueries({
        queryKey: conversationMessagesQueryKey(variables.conversationId),
      });
    },
    onError: (error, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      setActionError(error instanceof Error ? error.message : String(error));
    },
  });

  const clearContextMutation = useMutation({
    mutationFn: async (variables: {
      readonly conversationId: string;
      readonly sessionGeneration: number;
    }) => {
      return clearConfirmedContext(variables.conversationId);
    },
    onSuccess: (_, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      void queryClient.invalidateQueries({
        queryKey: explorationSummaryQueryKey(variables.conversationId),
      });
      void queryClient.invalidateQueries({
        queryKey: confirmedContextQueryKey(variables.conversationId),
      });
    },
    onError: (error, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      setActionError(error instanceof Error ? error.message : String(error));
    },
  });

  const renameMutation = useMutation({
    mutationFn: async (variables: {
      readonly conversationId: string;
      readonly title: string;
      readonly sessionGeneration: number;
    }) => {
      return renameConversation(variables.conversationId, { title: variables.title });
    },
    onSuccess: (updated, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      syncConversationIntoCaches(queryClient, updated);
      if (conversationId === variables.conversationId) {
        setEditingTitle(false);
        setTitleInput('');
        setActionError(null);
      }
    },
    onError: (error, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      if (conversationId === variables.conversationId) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    },
  });

  function handleStartConversation(): void {
    setActionError(null);
    const clientCreationId = ensurePendingNewCreationId();
    const trimmedDraft = draftState.draft.trim();
    const suggestedTitle = trimmedDraft.length > 0 ? trimmedDraft.slice(0, 60) : undefined;
    createMutation.mutate({
      clientCreationId,
      sessionGeneration: useAuthStore.getState().sessionGeneration,
      ...(suggestedTitle ? { title: suggestedTitle } : {}),
    });
  }

  function resolveScopeForSubmission(): DataSourceScope | undefined {
    if (effectiveDataSourceScope.mode !== 'none' || draftState.dataSourceScopeExplicit) {
      return effectiveDataSourceScope;
    }
    return undefined;
  }

  function handleSendMessage(): void {
    const content = draftState.draft;
    if (!content.trim() || sendMutation.isPending || hasActiveTask) return;
    setActionError(null);
    const clientCreationId = !conversationId ? ensurePendingNewCreationId() : undefined;
    const matchingConfirmation =
      confirmedSwitch && draftState.selectedModelId === confirmedSwitch.modelId
        ? confirmedSwitch
        : null;
    const scopeToSend = resolveScopeForSubmission();
    sendMutation.mutate({
      targetConversationId: conversationId,
      action: 'send',
      content,
      modelId: draftState.selectedModelId,
      skillId: draftState.selectedSkillId,
      ...(matchingConfirmation
        ? {
            historyMode: matchingConfirmation.historyMode,
            confirmedRecipient: matchingConfirmation.confirmedRecipient,
          }
        : {}),
      ...(scopeToSend ? { dataSourceScope: scopeToSend } : {}),
      clientCreationId,
      clientRequestId: crypto.randomUUID(),
      sessionGeneration: useAuthStore.getState().sessionGeneration,
    });
  }

  function handleClarificationSubmit(
    payload: SubmitClarificationResponse,
    displayText: string,
  ): void {
    if (!conversationId || sendMutation.isPending || hasActiveTask) return;
    setActionError(null);
    const matchingConfirmation =
      confirmedSwitch && draftState.selectedModelId === confirmedSwitch.modelId
        ? confirmedSwitch
        : null;
    const scopeToSend = resolveScopeForSubmission();
    sendMutation.mutate({
      targetConversationId: conversationId,
      action: 'send',
      content: displayText,
      modelId: draftState.selectedModelId,
      skillId: draftState.selectedSkillId,
      ...(matchingConfirmation
        ? {
            historyMode: matchingConfirmation.historyMode,
            confirmedRecipient: matchingConfirmation.confirmedRecipient,
          }
        : {}),
      ...(scopeToSend ? { dataSourceScope: scopeToSend } : {}),
      clarificationResponse: payload,
      clientRequestId: crypto.randomUUID(),
      sessionGeneration: useAuthStore.getState().sessionGeneration,
    });
  }

  function handleSkipClarification(clarificationId: string): void {
    setDismissedClarificationIds((prev) => {
      const next = new Set(prev);
      next.add(clarificationId);
      return next;
    });
    if (conversationId) {
      void dismissClarification(conversationId, clarificationId)
        .then(() => {
          void queryClient.invalidateQueries({
            queryKey: explorationSummaryQueryKey(conversationId),
          });
        })
        .catch(() => {
          // Best-effort persistence: optimistic local dismissal remains visible.
        });
    }
    draftInputRef.current?.focus();
  }

  function handleRelatedTaskAction(
    action: Exclude<TaskAction, 'send'>,
    relatedTaskId: string,
    content: string,
  ): void {
    if (!conversationId || !content.trim() || sendMutation.isPending || hasActiveTask) {
      return;
    }
    setActionError(null);

    const selectedModel = draftState.selectedModelId
      ? availableModels.find((m) => m.id === draftState.selectedModelId) ?? null
      : null;
    const matchingConfirmation =
      confirmedSwitch && draftState.selectedModelId === confirmedSwitch.modelId
        ? confirmedSwitch
        : null;

    if (selectedModel && lastRecipient && !matchingConfirmation) {
      const targetRecipient: ConfirmedRecipient = {
        providerId: selectedModel.providerId,
        protocol: selectedModel.providerProtocol,
        providerConfigVersion: selectedModel.providerConfigVersion,
      };
      if (!isSameModelRecipient(lastRecipient, targetRecipient)) {
        setPendingTaskAction({ action, relatedTaskId, content });
        setPendingSwitchModel(selectedModel);
        return;
      }
    }

    const scopeToSend = resolveScopeForSubmission();
    sendMutation.mutate({
      targetConversationId: conversationId,
      action,
      relatedTaskId,
      content,
      modelId: draftState.selectedModelId,
      skillId: draftState.selectedSkillId,
      ...(matchingConfirmation
        ? {
            historyMode: matchingConfirmation.historyMode,
            confirmedRecipient: matchingConfirmation.confirmedRecipient,
          }
        : {}),
      ...(scopeToSend ? { dataSourceScope: scopeToSend } : {}),
      clientRequestId: crypto.randomUUID(),
      sessionGeneration: useAuthStore.getState().sessionGeneration,
    });
  }

  function handleBeginRename(): void {
    if (!activeConversation) return;
    setTitleInput(activeConversation.title);
    setEditingTitle(true);
    setActionError(null);
  }

  function handleSaveRename(): void {
    if (!conversationId) return;
    const trimmed = titleInput.trim();
    if (!trimmed) return;
    renameMutation.mutate({
      conversationId,
      title: trimmed,
      sessionGeneration: useAuthStore.getState().sessionGeneration,
    });
  }

  const checkReceiptMutation = useMutation({
    mutationFn: async (variables: {
      readonly conversationId: string;
      readonly clientRequestId: string;
      readonly sessionGeneration: number;
    }) => {
      return lookupTaskReceipt(variables.conversationId, variables.clientRequestId);
    },
    onMutate: () => {
      setSealLostError(false);
      setReceiptState({ outcome: 'checking', errorMessage: null });
    },
    onSuccess: (result, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      if (result.status === 'accepted') {
        setReceiptState({ outcome: 'accepted', receipt: result.receipt, errorMessage: null });
      } else if (result.status === 'sealed') {
        setReceiptState({ outcome: 'sealed', receipt: null, errorMessage: null });
      } else if (result.status === 'not_found') {
        setReceiptState({ outcome: 'not_found', errorMessage: null });
      } else {
        setReceiptState({ outcome: 'network_error', errorMessage: result.message });
      }
    },
    onError: (error, variables) => {
      if (
        error instanceof StaleSessionError ||
        useAuthStore.getState().sessionGeneration !== variables.sessionGeneration
      ) {
        return;
      }
      setReceiptState({
        outcome: 'network_error',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const sealMutation = useMutation({
    mutationFn: async (variables: {
      readonly conversationId: string;
      readonly clientRequestId: string;
      readonly sessionGeneration: number;
    }) => {
      return sealTaskRequest(variables.conversationId, variables.clientRequestId);
    },
    onSuccess: (result, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      setSealLostError(false);
      if (result.status === 'accepted') {
        setReceiptState({ outcome: 'accepted', receipt: result.receipt, errorMessage: null });
      } else {
        setReceiptState({ outcome: 'sealed', receipt: null, errorMessage: null });
      }
    },
    onError: (error, variables) => {
      if (
        error instanceof StaleSessionError ||
        useAuthStore.getState().sessionGeneration !== variables.sessionGeneration
      ) {
        return;
      }
      setSealLostError(true);
      setReceiptState({
        outcome: 'network_error',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const retrySameMutation = useMutation({
    mutationFn: async (variables: {
      readonly conversationId: string;
      readonly clientRequestId: string;
      readonly content: string;
      readonly modelId: string | null;
      readonly skillId: string | null;
      readonly sessionGeneration: number;
    }) => {
      return submitConversationTask(variables.conversationId, {
        clientRequestId: variables.clientRequestId,
        content: variables.content,
        modelId: variables.modelId,
        skillId: variables.skillId,
      });
    },
    onSuccess: (result, variables) => {
      if (useAuthStore.getState().sessionGeneration !== variables.sessionGeneration) {
        return;
      }
      setSealLostError(false);
      setReceiptState({ outcome: 'accepted', receipt: result.receipt, errorMessage: null });
    },
    onError: (error, variables) => {
      if (
        error instanceof StaleSessionError ||
        useAuthStore.getState().sessionGeneration !== variables.sessionGeneration
      ) {
        return;
      }
      setReceiptState({
        outcome: 'network_error',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const activePending =
    pendingSubmission &&
    pendingSubmission.userId === currentUserId &&
    pendingSubmission.conversationId === conversationId &&
    pendingSubmission.clientRequestId
      ? pendingSubmission
      : null;

  const recoveredTaskId =
    recoveredReceipt?.clientRequestId === activePending?.clientRequestId
      ? recoveredReceipt?.taskId ?? null
      : activePending?.taskId ?? null;

  const canRetrySameBody =
    Boolean(activePending) &&
    draftState.draft.trim().length > 0 &&
    (receiptOutcome === 'network_error' || receiptOutcome === 'not_found');

  const displayTitle = activeConversation
    ? activeConversation.title || t('conversations:untitledConversation')
    : t('conversations:newChatTitle');

  const availableModels = availableModelsQuery.data?.items ?? [];
  const availableSkills = skillsQuery.data?.items ?? [];
  const lastRecipient = messagesQuery.data?.lastRecipient ?? null;
  const lastModelId = messagesQuery.data?.lastModelId ?? null;
  const lastModelUnavailable =
    Boolean(lastModelId) &&
    availableModelsQuery.isSuccess &&
    !availableModels.some((m) => m.id === lastModelId) &&
    !draftState.selectedModelId;
  const isSending = sendMutation.isPending || createMutation.isPending;

  function handleModelSelectChange(nextModelId: string): void {
    if (!nextModelId) {
      setPendingSwitchModel(null);
      setConfirmedSwitch(null);
      setSelectedModelId(activeKey, null);
      return;
    }
    const targetModel = availableModels.find((m) => m.id === nextModelId);
    if (!targetModel) {
      return;
    }
    const nextRecipient: ConfirmedRecipient = {
      providerId: targetModel.providerId,
      protocol: targetModel.providerProtocol,
      providerConfigVersion: targetModel.providerConfigVersion,
    };
    if (lastRecipient && !isSameModelRecipient(lastRecipient, nextRecipient)) {
      setPendingSwitchModel(targetModel);
      return;
    }
    setPendingSwitchModel(null);
    setConfirmedSwitch(null);
    setSelectedModelId(activeKey, nextModelId);
  }

  function handleConfirmModelSwitch(historyMode: 'include_history' | 'current_turn_only'): void {
    if (!pendingSwitchModel) return;
    const recipient: ConfirmedRecipient = {
      providerId: pendingSwitchModel.providerId,
      protocol: pendingSwitchModel.providerProtocol,
      providerConfigVersion: pendingSwitchModel.providerConfigVersion,
    };
    setSelectedModelId(activeKey, pendingSwitchModel.id);
    if (pendingTaskAction && conversationId) {
      const actionToRun = pendingTaskAction;
      setPendingSwitchModel(null);
      setPendingTaskAction(null);
      setConfirmedSwitch(null);
      const scopeToSend = resolveScopeForSubmission();
      sendMutation.mutate({
        targetConversationId: conversationId,
        action: actionToRun.action,
        relatedTaskId: actionToRun.relatedTaskId,
        content: actionToRun.content,
        modelId: pendingSwitchModel.id,
        skillId: draftState.selectedSkillId,
        historyMode,
        confirmedRecipient: recipient,
        ...(scopeToSend ? { dataSourceScope: scopeToSend } : {}),
        clientRequestId: crypto.randomUUID(),
        sessionGeneration: useAuthStore.getState().sessionGeneration,
      });
      return;
    }
    setConfirmedSwitch({
      modelId: pendingSwitchModel.id,
      historyMode,
      confirmedRecipient: recipient,
    });
    setPendingSwitchModel(null);
  }

  const activeWorkspacePresentation = expandedPresentationId
    ? allPresentations.find((p) => p.id === expandedPresentationId) ?? null
    : null;

  return (
    <div
      className={cn(
        'mx-auto flex h-full w-full gap-4',
        activeWorkspacePresentation ? 'max-w-[1600px]' : 'max-w-6xl',
      )}
    >
      <aside
        aria-label={t('conversations:recentListLabel')}
        className="flex w-64 shrink-0 flex-col gap-3 rounded-sm border border-border bg-card p-3"
      >
        <Button asChild variant="secondary" size="sm" className="w-full justify-start">
          <Link to="/workspace">
            <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
            {t('conversations:newChatButton')}
          </Link>
        </Button>

        <div className="flex flex-1 flex-col gap-1 overflow-y-auto">
          <p className="px-2 text-xs font-medium text-muted-foreground">
            {t('conversations:recentListLabel')}
          </p>

          {listQuery.isPending && (
            <p className="px-2 py-2 text-xs text-muted-foreground">{t('common:loading')}</p>
          )}

          {listQuery.isError && (
            <p role="alert" className="px-2 py-2 text-xs text-destructive">
              {listQuery.error instanceof Error
                ? listQuery.error.message
                : String(listQuery.error)}
            </p>
          )}

          {listQuery.isSuccess && listQuery.data.items.length === 0 && (
            <p className="px-2 py-2 text-xs text-muted-foreground">
              {t('conversations:emptyList')}
            </p>
          )}

          {listQuery.data?.items.map((item) => {
            const isSelected = item.id === conversationId;
            return (
              <Link
                key={item.id}
                to="/workspace/$conversationId"
                params={{ conversationId: item.id }}
                className={cn(
                  'truncate rounded-sm px-2.5 py-2 text-sm transition-colors',
                  isSelected
                    ? 'bg-accent font-medium text-accent-foreground'
                    : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                )}
              >
                {item.title || t('conversations:untitledConversation')}
              </Link>
            );
          })}
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col gap-4">
        <Card className="flex flex-1 flex-col">
          <CardHeader className="border-b border-split pb-3">
            {editingTitle && activeConversation ? (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  handleSaveRename();
                }}
              >
                <Label htmlFor="conversation-title-input" className="sr-only">
                  {t('conversations:renameLabel')}
                </Label>
                <Input
                  id="conversation-title-input"
                  value={titleInput}
                  maxLength={CONVERSATION_TITLE_MAX_LENGTH}
                  onChange={(event) => setTitleInput(event.target.value)}
                  placeholder={t('conversations:renamePlaceholder')}
                  className="max-w-sm"
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={renameMutation.isPending || !titleInput.trim()}
                >
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('common:save')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditingTitle(false);
                    setTitleInput('');
                  }}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('common:cancel')}
                </Button>
              </form>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <div>
                  <CardTitle>{displayTitle}</CardTitle>
                  <CardDescription>
                    {conversationId
                      ? t('conversations:conversationSubtitle')
                      : t('conversations:blankWorkbenchHint')}
                  </CardDescription>
                </div>
                {activeConversation && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleBeginRename}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    {t('conversations:renameButton')}
                  </Button>
                )}
              </div>
            )}
          </CardHeader>

          <CardContent className="flex flex-1 flex-col justify-between gap-4 pt-4">
            <div className="flex flex-1 flex-col gap-3 overflow-y-auto">
              {actionError && <Alert variant="destructive">{actionError}</Alert>}

              {conversationId && detailQuery.isPending && (
                <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
              )}

              {conversationId && detailQuery.isError && (
                <Alert variant="destructive" className="flex items-center justify-between gap-3">
                  <span>{t('conversations:loadDetailFailed')}</span>
                  <Button asChild variant="secondary" size="sm">
                    <Link to="/workspace">{t('conversations:newChatButton')}</Link>
                  </Button>
                </Alert>
              )}

              {!conversationId && (
                <div className="rounded-sm border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                  {t('conversations:blankStateMessage')}
                </div>
              )}

              {activeConversation && activePending && (
                <Alert
                  variant={receiptOutcome === 'network_error' ? 'destructive' : 'default'}
                  className="space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">{t('conversations:recoveryTitle')}</span>
                    <Badge variant={receiptOutcome === 'sealed' ? 'secondary' : 'outline'}>
                      {receiptOutcome === 'checking' && t('conversations:recoveryStatusChecking')}
                      {receiptOutcome === 'network_error' && t('conversations:recoveryStatusNetworkError')}
                      {receiptOutcome === 'not_found' && t('conversations:recoveryStatusNotFound')}
                      {receiptOutcome === 'accepted' && t('conversations:recoveryStatusAccepted')}
                      {receiptOutcome === 'sealed' && t('conversations:recoveryStatusSealed')}
                      {receiptOutcome === 'idle' && t('conversations:recoveryStatusNotFound')}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-muted-foreground">
                    <span>
                      {t('conversations:recoveryRequestIdLabel')}: {activePending.clientRequestId}
                    </span>
                    {recoveredTaskId && (
                      <span>
                        {t('conversations:recoveryTaskIdLabel')}: {recoveredTaskId}
                      </span>
                    )}
                  </div>
                  {sealLostError && (
                    <p className="text-xs text-destructive">
                      {t('conversations:recoverySealResponseLost')}
                    </p>
                  )}
                  {receiptErrorMessage && !sealLostError && (
                    <p className="text-xs text-muted-foreground">{receiptErrorMessage}</p>
                  )}
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={checkReceiptMutation.isPending || sealMutation.isPending}
                      onClick={() =>
                        checkReceiptMutation.mutate({
                          conversationId: activePending.conversationId!,
                          clientRequestId: activePending.clientRequestId!,
                          sessionGeneration: useAuthStore.getState().sessionGeneration,
                        })
                      }
                    >
                      {t('conversations:recoveryCheckButton')}
                    </Button>
                    {canRetrySameBody && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={retrySameMutation.isPending}
                        onClick={() =>
                          retrySameMutation.mutate({
                            conversationId: activePending.conversationId!,
                            clientRequestId: activePending.clientRequestId!,
                            content: draftState.draft,
                            modelId: draftState.selectedModelId,
                            skillId: draftState.selectedSkillId,
                            sessionGeneration: useAuthStore.getState().sessionGeneration,
                          })
                        }
                      >
                        {t('conversations:recoveryRetrySameButton')}
                      </Button>
                    )}
                    {receiptOutcome !== 'accepted' && receiptOutcome !== 'sealed' && (
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={sealMutation.isPending}
                        onClick={() =>
                          sealMutation.mutate({
                            conversationId: activePending.conversationId!,
                            clientRequestId: activePending.clientRequestId!,
                            sessionGeneration: useAuthStore.getState().sessionGeneration,
                          })
                        }
                      >
                        {sealMutation.isPending
                          ? t('conversations:recoverySealingButton')
                          : t('conversations:recoverySealButton')}
                      </Button>
                    )}
                    {receiptOutcome === 'sealed' && (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          setSealLostError(false);
                          clearPendingSubmissionState();
                        }}
                      >
                        {t('conversations:recoveryStartNewButton')}
                      </Button>
                    )}
                    {receiptOutcome === 'accepted' && recoveredTaskId && (
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled
                        title={recoveredTaskId}
                      >
                        {t('conversations:recoveryStopTaskButton')}
                      </Button>
                    )}
                  </div>
                </Alert>
              )}

              {activeConversation &&
                messagesQuery.isSuccess &&
                messagesQuery.data.messages.length === 0 && (
                  <div className="rounded-sm border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                    {t('conversations:taskComingSoonMessage')}
                  </div>
                )}

              {messagesQuery.data?.messages.map((msg) => {
                const task = taskById.get(msg.taskId);
                if (msg.role === 'user') {
                  return (
                    <div
                      key={msg.id}
                      className="ml-auto max-w-[85%] rounded-sm border border-border bg-accent/50 px-3.5 py-2.5 text-sm whitespace-pre-wrap break-words text-foreground"
                    >
                      {msg.content}
                    </div>
                  );
                }

                const isHidden = msg.status === 'hidden';
                const isStreaming =
                  msg.status === 'streaming' ||
                  (task ? isActiveTaskStatus(task.status) : false);
                const liveText =
                  isStreaming && !isHidden && streamingState?.taskId === msg.taskId
                    ? streamingState.text
                    : '';
                const displayContent = liveText || msg.content;
                const isFailed = task?.status === 'failed';
                const isCancelled = task?.status === 'cancelled';
                const isInterrupted = task?.status === 'interrupted';
                const isTerminal = task ? isTerminalTaskStatus(task.status) : false;
                const userPrompt = task ? userMessageContentByTaskId.get(task.id) ?? null : null;
                const canRegenerate = Boolean(
                  task && isTerminal && userPrompt && !hasActiveTask && !isSending,
                );
                const canContinue = Boolean(
                  task &&
                    (task.status === 'interrupted' ||
                      task.status === 'cancelled' ||
                      task.status === 'failed') &&
                    task.terminationCategory !== 'security' &&
                    !isHidden &&
                    !hasActiveTask &&
                    !isSending,
                );

                return (
                  <div
                    key={msg.id}
                    className="mr-auto w-full max-w-[92%] space-y-2 rounded-sm border border-border bg-card px-4 py-3"
                  >
                    {task && (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <Badge variant={task.action === 'send' ? 'outline' : 'secondary'}>
                          {task.action === 'regenerate'
                            ? t('conversations:actionRegenerate')
                            : task.action === 'continue'
                              ? t('conversations:actionContinue')
                              : t('conversations:actionSend')}
                        </Badge>
                        {task.relatedTaskId && (
                          <span className="font-mono text-muted-foreground">
                            {t('conversations:relatedTaskRef', {
                              id: task.relatedTaskId.slice(0, 8),
                            })}
                          </span>
                        )}
                        {task.modelCallsUsed > 1 && (
                          <Badge variant="outline">
                            {t('conversations:actionModelRetry', {
                              count: task.modelCallsUsed,
                            })}
                          </Badge>
                        )}
                        {isStreaming && streamingState?.taskId === msg.taskId && streamingState.pollingFallback && (
                          <div className="flex items-center gap-2">
                            <span className="text-muted-foreground">
                              {t('conversations:pollingFallbackNotice')}
                            </span>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-6 px-2 text-xs"
                              onClick={() => {
                                setStreamingState((prev) =>
                                  prev && prev.taskId === msg.taskId
                                    ? { ...prev, pollingFallback: false }
                                    : prev,
                                );
                                sseSubscriptionRef.current?.reconnect();
                              }}
                            >
                              {t('conversations:reconnectStream')}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}

                    {isHidden ? (
                      <Alert variant="destructive">{t('conversations:hiddenBySecurity')}</Alert>
                    ) : isStreaming && !displayContent ? (
                      <p className="text-sm text-muted-foreground">
                        {streamingState?.taskId === msg.taskId && streamingState.explorationStatus
                          ? streamingState.explorationStatus
                          : t('conversations:taskRunningHint')}
                      </p>
                    ) : displayContent ? (
                      <SafeMarkdown content={displayContent} />
                    ) : null}

                    {isStreaming &&
                      !isHidden &&
                      displayContent &&
                      streamingState?.taskId === msg.taskId &&
                      streamingState.explorationStatus && (
                        <div className="text-xs text-muted-foreground">
                          <Badge variant="outline" className="text-[11px]">
                            {streamingState.explorationStatus}
                          </Badge>
                        </div>
                      )}

                    {!isHidden &&
                      (presentationsByTaskId.get(msg.taskId) ?? []).map((presentation) => (
                        <ExplorationPresentationCard
                          key={presentation.id}
                          presentation={presentation}
                          mode="inline"
                          isExpandedInWorkspace={expandedPresentationId === presentation.id}
                          onExpandWorkspace={() => setExpandedPresentationId(presentation.id)}
                          onCollapseWorkspace={() => setExpandedPresentationId(null)}
                          renderPresentationActions={renderPresentationActions}
                          renderTableActions={renderTableActions}
                        />
                      ))}

                    {!isHidden &&
                      (clarificationsByTaskId.get(msg.taskId) ?? [])
                        .filter((c) => c.status !== 'open' || !dismissedClarificationIds.has(c.id))
                        .map((clarification) => (
                          <ExplorationClarificationCard
                            key={clarification.id}
                            clarification={clarification}
                            disabled={hasActiveTask}
                            submitting={sendMutation.isPending}
                            onSubmit={handleClarificationSubmit}
                            onSkip={() => handleSkipClarification(clarification.id)}
                          />
                        ))}

                    {isFailed && task && (
                      <Alert variant="destructive">
                        {`${t('conversations:taskFailedPrefix')}: ${t(resolveTaskErrorKey(task.errorMessageKey))}${task.errorCode ? ` (${task.errorCode})` : ''}`}
                      </Alert>
                    )}

                    {isCancelled && (
                      <p className="text-xs text-muted-foreground">
                        {t('conversations:taskCancelledNotice')}
                      </p>
                    )}

                    {isInterrupted && (
                      <p className="text-xs text-muted-foreground">
                        {t('conversations:taskInterruptedNotice')}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-split pt-2 text-xs text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-3">
                        {task && (
                          <>
                            <span>
                              {t('conversations:metaModelCalls', {
                                count: task.modelCallsUsed,
                              })}
                            </span>
                            {task.durationMs !== null && (
                              <span>
                                {t('conversations:metaDurationMs', {
                                  ms: task.durationMs,
                                })}
                              </span>
                            )}
                            {task.usage.usageAvailable &&
                            task.usage.inputTokens !== null &&
                            task.usage.outputTokens !== null ? (
                              <span>
                                {t('conversations:metaTokens', {
                                  input: task.usage.inputTokens,
                                  output: task.usage.outputTokens,
                                })}
                              </span>
                            ) : (
                              <span>{t('conversations:metaTokensUnknown')}</span>
                            )}
                            {task.usage.estimatedCost !== null && task.usage.currency && (
                              <span>
                                {t('conversations:metaCost', {
                                  amount: task.usage.estimatedCost,
                                  currency: task.usage.currency,
                                })}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {isStreaming && task && conversationId && (
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            disabled={task.status === 'cancelling' || cancelTaskMutation.isPending}
                            onClick={() =>
                              cancelTaskMutation.mutate({
                                conversationId,
                                taskId: task.id,
                                sessionGeneration: useAuthStore.getState().sessionGeneration,
                              })
                            }
                          >
                            <Square className="h-3 w-3" aria-hidden="true" />
                            {task.status === 'cancelling' || cancelTaskMutation.isPending
                              ? t('conversations:cancellingTaskButton')
                              : t('conversations:cancelTaskButton')}
                          </Button>
                        )}
                        {canContinue && task && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={hasActiveTask || isSending}
                            onClick={() =>
                              handleRelatedTaskAction(
                                'continue',
                                task.id,
                                t('conversations:continuePromptText'),
                              )
                            }
                          >
                            <Play className="h-3 w-3" aria-hidden="true" />
                            {t('conversations:continueButton')}
                          </Button>
                        )}
                        {canRegenerate && task && userPrompt && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={hasActiveTask || isSending}
                            onClick={() =>
                              handleRelatedTaskAction('regenerate', task.id, userPrompt)
                            }
                          >
                            <RotateCw className="h-3 w-3" aria-hidden="true" />
                            {t('conversations:regenerateButton')}
                          </Button>
                        )}
                        {!isHidden && msg.content && <CopyAnswerButton text={msg.content} />}
                      </div>
                    </div>
                  </div>
                );
              })}

              {orphanPresentations.map((presentation) => (
                <div key={presentation.id} className="mr-auto w-full max-w-[92%]">
                  <ExplorationPresentationCard
                    presentation={presentation}
                    mode="inline"
                    isExpandedInWorkspace={expandedPresentationId === presentation.id}
                    onExpandWorkspace={() => setExpandedPresentationId(presentation.id)}
                    onCollapseWorkspace={() => setExpandedPresentationId(null)}
                    renderPresentationActions={renderPresentationActions}
                    renderTableActions={renderTableActions}
                  />
                </div>
              ))}

              {orphanClarifications
                .filter((c) => c.status !== 'open' || !dismissedClarificationIds.has(c.id))
                .map((clarification) => (
                  <div key={clarification.id} className="mr-auto w-full max-w-[92%]">
                    <ExplorationClarificationCard
                      clarification={clarification}
                      disabled={hasActiveTask}
                      submitting={sendMutation.isPending}
                      onSubmit={handleClarificationSubmit}
                      onSkip={() => handleSkipClarification(clarification.id)}
                    />
                  </div>
                ))}
            </div>

            <div className="space-y-3 border-t border-split pt-4">
              {conversationId && explorationSummary && (
                <ConfirmedContextBar
                  context={explorationSummary.confirmedContext}
                  clearing={clearContextMutation.isPending}
                  onClear={() =>
                    clearContextMutation.mutate({
                      conversationId,
                      sessionGeneration: useAuthStore.getState().sessionGeneration,
                    })
                  }
                />
              )}

              {lastModelUnavailable && (
                <Alert variant="destructive">
                  {t('conversations:modelReconfirmationNotice')}
                </Alert>
              )}

              {pendingSwitchModel && lastRecipient && (
                <Alert role="alertdialog" aria-label={t('conversations:crossProviderTitle')} className="space-y-2">
                  <div className="space-y-1 text-xs">
                    <p className="font-medium text-foreground">
                      {t('conversations:crossProviderTitle')}
                    </p>
                    <p className="text-muted-foreground">
                      {t('conversations:crossProviderDescription')}
                    </p>
                    <p className="text-muted-foreground">
                      {t('conversations:crossProviderCurrentRecipient', {
                        provider: lastRecipient.providerName,
                        protocol: lastRecipient.protocol,
                        version: lastRecipient.providerConfigVersion,
                      })}
                    </p>
                    <p className="font-medium text-foreground">
                      {t('conversations:crossProviderNewRecipient', {
                        provider: pendingSwitchModel.providerName,
                        model: pendingSwitchModel.displayName,
                        protocol: pendingSwitchModel.providerProtocol,
                        version: pendingSwitchModel.providerConfigVersion,
                      })}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => handleConfirmModelSwitch('include_history')}
                    >
                      {t('conversations:crossProviderIncludeHistory')}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => handleConfirmModelSwitch('current_turn_only')}
                    >
                      {t('conversations:crossProviderCurrentTurnOnly')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setPendingSwitchModel(null);
                        setPendingTaskAction(null);
                      }}
                    >
                      {t('conversations:crossProviderCancel')}
                    </Button>
                  </div>
                </Alert>
              )}

              {confirmedSwitch && draftState.selectedModelId === confirmedSwitch.modelId && (
                <div className="flex items-center gap-2">
                  <Badge variant="outline">
                    {t('conversations:crossProviderPendingBadge', {
                      mode:
                        confirmedSwitch.historyMode === 'include_history'
                          ? t('conversations:crossProviderIncludeHistory')
                          : t('conversations:crossProviderCurrentTurnOnly'),
                    })}
                  </Badge>
                </div>
              )}

              <DataSourceScopeSelector
                canUseDataSources={canUseDataSources}
                authorizedSources={authorizedSources}
                sourcesLoaded={authorizedSourcesQuery.isSuccess}
                scope={effectiveDataSourceScope}
                disabled={isSending || hasActiveTask}
                onChange={(nextScope) => setDataSourceScope(activeKey, nextScope)}
              />

              <div className="flex flex-wrap gap-3">
                <div className="flex items-center gap-2">
                  <Label
                    htmlFor="conversation-model-select"
                    className="text-xs text-muted-foreground"
                  >
                    {t('conversations:modelLabel')}
                  </Label>
                  <select
                    id="conversation-model-select"
                    value={draftState.selectedModelId ?? ''}
                    onChange={(event) => handleModelSelectChange(event.target.value)}
                    className="h-8 rounded-sm border border-border bg-background px-2 text-xs text-foreground"
                  >
                    <option value="">
                      {availableModels.length === 0 && availableModelsQuery.isSuccess
                        ? t('conversations:noAvailableModels')
                        : t('conversations:modelDefaultOption')}
                    </option>
                    {availableModels.map((model) => (
                      <option key={model.id} value={model.id}>
                        {`${model.displayName} (${model.providerName})`}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex items-center gap-2">
                  <Label
                    htmlFor="conversation-skill-select"
                    className="text-xs text-muted-foreground"
                  >
                    {t('conversations:skillLabel')}
                  </Label>
                  <select
                    id="conversation-skill-select"
                    value={draftState.selectedSkillId ?? ''}
                    onChange={(event) =>
                      setSelectedSkillId(activeKey, event.target.value || null)
                    }
                    className="h-8 rounded-sm border border-border bg-background px-2 text-xs text-foreground"
                  >
                    <option value="">{t('conversations:skillNoneOption')}</option>
                    {availableSkills.map((skill) => (
                      <option key={skill.id} value={skill.id} title={skill.description}>
                        {skill.id}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="conversation-draft-input" className="sr-only">
                  {t('conversations:draftLabel')}
                </Label>
                <textarea
                  ref={draftInputRef}
                  id="conversation-draft-input"
                  rows={3}
                  value={draftState.draft}
                  onChange={(event) => setDraft(activeKey, event.target.value)}
                  placeholder={
                    effectiveDataSourceScope.mode === 'none'
                      ? t('conversations:draftPlaceholder')
                      : t('conversations:draftPlaceholderExplore')
                  }
                  className="w-full resize-none rounded-sm border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    {!conversationId && pendingNewCreationId
                      ? t('conversations:retrySameRequestHint')
                      : t('conversations:draftMemoryHint')}
                  </span>
                  <div className="flex items-center gap-2">
                    {!conversationId && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={isSending}
                        onClick={handleStartConversation}
                      >
                        {createMutation.isPending
                          ? t('conversations:creatingButton')
                          : pendingNewCreationId
                            ? t('conversations:retryCreateButton')
                            : t('conversations:startConversationButton')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      disabled={isSending || !draftState.draft.trim() || hasActiveTask}
                      onClick={handleSendMessage}
                    >
                      <Send className="h-3.5 w-3.5" aria-hidden="true" />
                      {sendMutation.isPending
                        ? t('conversations:sendingButton')
                        : t('conversations:sendButton')}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      </section>

      {activeWorkspacePresentation && (
        <AnalysisWorkspacePanel
          presentations={allPresentations}
          activePresentationId={activeWorkspacePresentation.id}
          width={workspaceWidth}
          onWidthChange={setWorkspaceWidth}
          onSelectPresentation={setExpandedPresentationId}
          onClose={() => setExpandedPresentationId(null)}
          renderPresentationActions={renderPresentationActions}
          renderTableActions={renderTableActions}
        />
      )}
    </div>
  );
}
