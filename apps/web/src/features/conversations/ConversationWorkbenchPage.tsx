import { CONVERSATION_TITLE_MAX_LENGTH } from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Check, MessageSquarePlus, Pencil, X } from 'lucide-react';
import { useEffect, useState } from 'react';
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
import { cn } from '@/lib/cn';
import { StaleSessionError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import {
  EMPTY_CONVERSATION_DRAFT,
  NEW_CONVERSATION_KEY,
  useConversationStore,
} from './conversation-store';
import {
  CONVERSATIONS_QUERY_KEY,
  DEFAULT_RECENT_CONVERSATIONS_QUERY,
  conversationDetailQueryKey,
  conversationsListQueryKey,
  createConversation,
  fetchConversationDetail,
  fetchConversations,
  lookupTaskReceipt,
  renameConversation,
  sealTaskRequest,
  submitConversationTask,
  syncConversationIntoCaches,
} from './conversations-api';

interface ConversationWorkbenchPageProps {
  readonly conversationId?: string;
}

export function ConversationWorkbenchPage({ conversationId }: ConversationWorkbenchPageProps) {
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

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [sealLostError, setSealLostError] = useState(false);

  // Hydrate strict ID-only recovery metadata from sessionStorage for the active user.
  useEffect(() => {
    hydratePendingSubmission(currentUserId);
  }, [currentUserId, hydratePendingSubmission]);

  // Reset inline rename editor when navigating to a different conversation.
  useEffect(() => {
    setEditingTitle(false);
    setTitleInput('');
    setActionError(null);
    setSealLostError(false);
  }, [conversationId]);

  const listQuery = useQuery({
    queryKey: conversationsListQueryKey(DEFAULT_RECENT_CONVERSATIONS_QUERY),
    queryFn: ({ signal }) => fetchConversations(DEFAULT_RECENT_CONVERSATIONS_QUERY, signal),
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

  const activeConversation =
    conversationId && detailQuery.data && detailQuery.data.id === conversationId
      ? detailQuery.data
      : null;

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
      // Guard: only update inline editor UI if user is still viewing this exact conversation.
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
    const suggestedTitle =
      trimmedDraft.length > 0 ? trimmedDraft.slice(0, 60) : undefined;
    createMutation.mutate({
      clientCreationId,
      sessionGeneration: useAuthStore.getState().sessionGeneration,
      ...(suggestedTitle ? { title: suggestedTitle } : {}),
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

  return (
    <div className="mx-auto flex h-full w-full max-w-6xl gap-4">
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
            <p className="px-2 py-2 text-xs text-muted-foreground">
              {t('common:loading')}
            </p>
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

      <section className="flex flex-1 flex-col gap-4">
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
            <div className="flex flex-1 flex-col gap-3">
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

              {activeConversation && (
                <div className="rounded-sm border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                  {t('conversations:taskComingSoonMessage')}
                </div>
              )}
            </div>

            <div className="space-y-3 border-t border-split pt-4">
              <div className="flex flex-wrap gap-3">
                <div className="flex items-center gap-2">
                  <Label htmlFor="conversation-model-select" className="text-xs text-muted-foreground">
                    {t('conversations:modelLabel')}
                  </Label>
                  <select
                    id="conversation-model-select"
                    value={draftState.selectedModelId ?? ''}
                    onChange={(event) =>
                      setSelectedModelId(activeKey, event.target.value || null)
                    }
                    className="h-8 rounded-sm border border-border bg-background px-2 text-xs text-foreground"
                  >
                    <option value="">{t('conversations:modelDefaultOption')}</option>
                  </select>
                </div>

                <div className="flex items-center gap-2">
                  <Label htmlFor="conversation-skill-select" className="text-xs text-muted-foreground">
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
                    <option value="structured-answer">structured-answer</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="conversation-draft-input" className="sr-only">
                  {t('conversations:draftLabel')}
                </Label>
                <textarea
                  id="conversation-draft-input"
                  rows={3}
                  value={draftState.draft}
                  onChange={(event) => setDraft(activeKey, event.target.value)}
                  placeholder={t('conversations:draftPlaceholder')}
                  className="w-full resize-none rounded-sm border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    {!conversationId && pendingNewCreationId
                      ? t('conversations:retrySameRequestHint')
                      : t('conversations:draftMemoryHint')}
                  </span>
                  {!conversationId && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={createMutation.isPending}
                      onClick={handleStartConversation}
                    >
                      {createMutation.isPending
                        ? t('conversations:creatingButton')
                        : pendingNewCreationId
                          ? t('conversations:retryCreateButton')
                          : t('conversations:startConversationButton')}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
