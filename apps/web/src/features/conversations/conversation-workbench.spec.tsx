import type { AvailableModelItem, ConversationDetail } from '@abi/shared';
import * as modelsApi from '@/features/models/models-api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAppLocale } from '@/i18n';
import { clearSessionAndCaches, useAuthStore } from '@/stores/auth-store';
import { ConversationWorkbenchPage } from './ConversationWorkbenchPage';
import { NEW_CONVERSATION_KEY, useConversationStore } from './conversation-store';
import * as conversationsApi from './conversations-api';

const CONV_1: ConversationDetail = {
  id: '11111111-1111-4111-8111-111111111111',
  clientCreationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  title: 'First chat',
  status: 'active',
  lastActivityAt: '2026-12-31T08:00:00.000Z',
  createdAt: '2026-12-31T08:00:00.000Z',
  updatedAt: '2026-12-31T08:00:00.000Z',
};

const CONV_2: ConversationDetail = {
  id: '22222222-2222-4222-8222-222222222222',
  clientCreationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  title: 'Second chat',
  status: 'active',
  lastActivityAt: '2026-12-31T08:05:00.000Z',
  createdAt: '2026-12-31T08:05:00.000Z',
  updatedAt: '2026-12-31T08:05:00.000Z',
};

function renderWithRouter(initialPath: string) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const rootRoute = createRootRoute();
  const workspaceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/workspace',
    component: () => <ConversationWorkbenchPage />,
  });
  const conversationRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/workspace/$conversationId',
    component: function ConversationRouteWrapper() {
      const { conversationId } = conversationRoute.useParams();
      return <ConversationWorkbenchPage conversationId={conversationId} />;
    },
  });

  const routeTree = rootRoute.addChildren([workspaceRoute, conversationRoute]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return { ...view, queryClient, router };
}

describe('ConversationWorkbenchPage & store', () => {
  beforeEach(async () => {
    await setAppLocale('en');
    useConversationStore.getState().reset();
    vi.spyOn(conversationsApi, 'fetchConversations').mockResolvedValue({
      items: [CONV_1, CONV_2],
      total: 2,
      page: 1,
      pageSize: 50,
    });
    vi.spyOn(conversationsApi, 'fetchSkills').mockResolvedValue({
      items: [
        {
          id: 'structured-answer',
          version: '1.0.0',
          description: 'Structured output',
          taskTypes: ['structured_answer'],
          sha256: 'a'.repeat(64),
        },
      ],
    });
    vi.spyOn(conversationsApi, 'fetchConversationDetail').mockImplementation(async (id) => {
      if (id === CONV_1.id) return CONV_1;
      if (id === CONV_2.id) return CONV_2;
      throw new Error('Not found');
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useConversationStore.getState().reset();
  });

  it('does not write to backend on blank workbench mount', async () => {
    const createSpy = vi.spyOn(conversationsApi, 'createConversation');
    renderWithRouter('/workspace');

    await screen.findByText('First chat');
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('reuses the same clientCreationId UUID when retrying after a failed create', async () => {
    const capturedIds: string[] = [];
    const createSpy = vi
      .spyOn(conversationsApi, 'createConversation')
      .mockImplementationOnce(async (req) => {
        capturedIds.push(req.clientCreationId);
        throw new Error('Network lost');
      })
      .mockImplementationOnce(async (req) => {
        capturedIds.push(req.clientCreationId);
        return {
          conversation: { ...CONV_1, clientCreationId: req.clientCreationId },
          created: false,
        };
      });

    const { router } = renderWithRouter('/workspace');
    await screen.findByText('First chat');

    const startBtn = screen.getByRole('button', { name: 'Start conversation' });
    fireEvent.click(startBtn);

    await screen.findByText('Network lost');
    const retryBtn = screen.getByRole('button', { name: 'Retry create' });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/workspace/${CONV_1.id}`);
    });
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(capturedIds[0]).toBeTruthy();
    expect(capturedIds[0]).toBe(capturedIds[1]);
    expect(useConversationStore.getState().pendingNewCreationId).toBeNull();
  });

  it('keeps drafts and skill selections isolated per conversation across switches', async () => {
    const { router } = renderWithRouter(`/workspace/${CONV_1.id}`);
    await screen.findByRole('heading', { name: 'First chat' });

    const draftInput = screen.getByLabelText('Message draft') as HTMLTextAreaElement;
    const skillSelect = screen.getByLabelText('Skill') as HTMLSelectElement;

    await screen.findByRole('option', { name: 'structured-answer' });
    fireEvent.change(draftInput, { target: { value: 'Draft for one' } });
    fireEvent.change(skillSelect, { target: { value: 'structured-answer' } });

    await act(async () => {
      await router.navigate({ to: '/workspace/$conversationId', params: { conversationId: CONV_2.id } });
    });
    await screen.findByRole('heading', { name: 'Second chat' });

    expect((screen.getByLabelText('Message draft') as HTMLTextAreaElement).value).toBe('');
    expect((screen.getByLabelText('Skill') as HTMLSelectElement).value).toBe('');

    fireEvent.change(screen.getByLabelText('Message draft'), { target: { value: 'Draft for two' } });

    await act(async () => {
      await router.navigate({ to: '/workspace/$conversationId', params: { conversationId: CONV_1.id } });
    });
    await screen.findByRole('heading', { name: 'First chat' });

    expect((screen.getByLabelText('Message draft') as HTMLTextAreaElement).value).toBe('Draft for one');
    expect((screen.getByLabelText('Skill') as HTMLSelectElement).value).toBe('structured-answer');
  });

  it('clears drafts, selections, and pending creation IDs on auth reset', () => {
    const store = useConversationStore.getState();
    store.setDraft(NEW_CONVERSATION_KEY, 'unsent secret');
    store.setDraft(CONV_1.id, 'another draft');
    store.setSelectedSkillId(CONV_1.id, 'structured-answer');
    const pendingId = store.ensurePendingNewCreationId();
    expect(pendingId).toBeTruthy();

    const queryClient = new QueryClient();
    useAuthStore.setState({ sessionGeneration: 1 });
    clearSessionAndCaches(queryClient);

    const after = useConversationStore.getState();
    expect(after.draftsByKey).toEqual({});
    expect(after.pendingNewCreationId).toBeNull();
  });

  it('does not let a late rename response close the rename editor of a newly active conversation', async () => {
    let resolveRename!: (value: ConversationDetail) => void;
    vi.spyOn(conversationsApi, 'renameConversation').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRename = resolve;
        }),
    );

    const { router, queryClient } = renderWithRouter(`/workspace/${CONV_1.id}`);
    await screen.findByRole('heading', { name: 'First chat' });

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Conversation title'), {
      target: { value: 'Updated first' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // Switch to CONV_2 and open its rename editor before CONV_1 rename settles.
    await act(async () => {
      await router.navigate({ to: '/workspace/$conversationId', params: { conversationId: CONV_2.id } });
    });
    await screen.findByRole('heading', { name: 'Second chat' });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Conversation title'), {
      target: { value: 'Editing second' },
    });

    // Now resolve the late rename for CONV_1.
    await act(async () => {
      resolveRename({ ...CONV_1, title: 'Updated first' });
    });

    // CONV_2 editor must stay open with its draft intact, while CONV_1 cache receives the update.
    expect((screen.getByLabelText('Conversation title') as HTMLInputElement).value).toBe('Editing second');
    expect(queryClient.getQueryData<ConversationDetail>(conversationsApi.conversationDetailQueryKey(CONV_1.id))?.title).toBe(
      'Updated first',
    );
  });

  it('renders Chinese copy when locale is zh-CN', async () => {
    await setAppLocale('zh-CN');
    renderWithRouter('/workspace');
    await screen.findByRole('button', { name: '开始对话' });
    expect(screen.getByText('最近对话')).toBeInTheDocument();
  });

  it('requires confirmation on cross-provider switch, keeps previous selection on cancel, and sends current_turn_only with confirmedRecipient', async () => {
    const providerA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const providerB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const modelA1: AvailableModelItem = {
      id: '10000000-0000-4000-8000-000000000001',
      providerId: providerA,
      providerName: 'OpenAI Local',
      providerProtocol: 'openai_chat_completions',
      providerConfigVersion: 1,
      upstreamModelId: 'gpt-local-1',
      displayName: 'Model A1',
      contextWindowTokens: 8192,
      maxOutputTokens: 1024,
      currency: 'USD',
      inputPricePerMillion: null,
      outputPricePerMillion: null,
      cacheReadPricePerMillion: null,
      cacheWritePricePerMillion: null,
      toolCallingStatus: 'unknown',
      usageStatus: 'unknown',
      cancelStatus: 'unknown',
      isDefault: false,
    };
    const modelB1: AvailableModelItem = {
      ...modelA1,
      id: '20000000-0000-4000-8000-000000000002',
      providerId: providerB,
      providerName: 'Anthropic Local',
      providerProtocol: 'anthropic_messages',
      providerConfigVersion: 2,
      upstreamModelId: 'claude-local-1',
      displayName: 'Model B1',
    };

    vi.spyOn(modelsApi, 'fetchAvailableModels').mockResolvedValue({
      items: [modelA1, modelB1],
      defaultModelId: null,
    });
    vi.spyOn(conversationsApi, 'fetchConversationMessages').mockResolvedValue({
      conversationId: CONV_1.id,
      messages: [],
      tasks: [],
      lastModelId: modelA1.id,
      lastRecipient: {
        providerId: providerA,
        providerName: 'OpenAI Local',
        protocol: 'openai_chat_completions',
        providerConfigVersion: 1,
      },
      contextStartTaskId: null,
    });
    const submitSpy = vi.spyOn(conversationsApi, 'submitTask').mockResolvedValue({
      receipt: {
        conversationId: CONV_1.id,
        clientRequestId: '30000000-0000-4000-8000-000000000003',
        taskId: '40000000-0000-4000-8000-000000000004',
        acceptedAt: '2026-12-31T08:10:00.000Z',
        status: 'accepted',
        action: 'send',
        reasonCode: null,
      },
      replayed: false,
    });

    renderWithRouter(`/workspace/${CONV_1.id}`);
    await screen.findByRole('heading', { name: 'First chat' });
    await screen.findByRole('option', { name: 'Model B1 (Anthropic Local)' });

    const select = screen.getByLabelText('Model') as HTMLSelectElement;
    // Start with Model A1 selected (same provider -> no confirmation).
    fireEvent.change(select, { target: { value: modelA1.id } });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(select.value).toBe(modelA1.id);

    // Try switching to Model B1 (different provider/protocol) -> opens confirmation.
    fireEvent.change(select, { target: { value: modelB1.id } });
    expect(await screen.findByRole('alertdialog', { name: 'Confirm Recipient Change' })).toBeInTheDocument();
    expect(screen.getByText(/Anthropic Local \/ Model B1/)).toBeInTheDocument();

    // Cancel preserves Model A1.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel switch' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(select.value).toBe(modelA1.id);

    // Switch again and choose "Current turn only".
    fireEvent.change(select, { target: { value: modelB1.id } });
    fireEvent.click(await screen.findByRole('button', { name: 'Current turn only' }));
    expect(select.value).toBe(modelB1.id);

    // Send a message and verify historyMode + confirmedRecipient payload.
    fireEvent.change(screen.getByLabelText('Message draft'), {
      target: { value: 'Fresh start question' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    const sentBody = submitSpy.mock.calls[0]![1];
    expect(sentBody.modelId).toBe(modelB1.id);
    expect(sentBody.historyMode).toBe('current_turn_only');
    expect(sentBody.confirmedRecipient).toEqual({
      providerId: providerB,
      protocol: 'anthropic_messages',
      providerConfigVersion: 2,
    });
  });

  it('warns when the previous conversation model is unavailable', async () => {
    vi.spyOn(modelsApi, 'fetchAvailableModels').mockResolvedValue({
      items: [],
      defaultModelId: null,
    });
    vi.spyOn(conversationsApi, 'fetchConversationMessages').mockResolvedValue({
      conversationId: CONV_1.id,
      messages: [],
      tasks: [],
      lastModelId: '99999999-9999-4999-8999-999999999999',
      lastRecipient: null,
      contextStartTaskId: null,
    });

    renderWithRouter(`/workspace/${CONV_1.id}`);
    expect(
      await screen.findByText(
        'The previous model used in this conversation is unavailable. Please reconfirm a model before sending.',
      ),
    ).toBeInTheDocument();
  });

  it('distinguishes action badges, hides continue on security-terminated tasks, and submits regenerate/continue with fresh request IDs', async () => {
    const taskInterruptedId = '50000000-0000-4000-8000-000000000001';
    const taskSecurityId = '50000000-0000-4000-8000-000000000002';
    const taskRegenId = '50000000-0000-4000-8000-000000000003';

    vi.spyOn(modelsApi, 'fetchAvailableModels').mockResolvedValue({
      items: [],
      defaultModelId: null,
    });
    vi.spyOn(conversationsApi, 'fetchConversationMessages').mockResolvedValue({
      conversationId: CONV_1.id,
      messages: [
        {
          id: '60000000-0000-4000-8000-000000000001',
          taskId: taskInterruptedId,
          role: 'user',
          status: 'completed',
          content: 'Question one',
          createdAt: '2026-12-31T08:00:00.000Z',
          updatedAt: '2026-12-31T08:00:00.000Z',
        },
        {
          id: '60000000-0000-4000-8000-000000000002',
          taskId: taskInterruptedId,
          role: 'assistant',
          status: 'partial',
          content: 'Partial safe output',
          createdAt: '2026-12-31T08:00:01.000Z',
          updatedAt: '2026-12-31T08:00:02.000Z',
        },
        {
          id: '60000000-0000-4000-8000-000000000003',
          taskId: taskSecurityId,
          role: 'user',
          status: 'completed',
          content: 'Question two',
          createdAt: '2026-12-31T08:01:00.000Z',
          updatedAt: '2026-12-31T08:01:00.000Z',
        },
        {
          id: '60000000-0000-4000-8000-000000000004',
          taskId: taskSecurityId,
          role: 'assistant',
          status: 'hidden',
          content: '',
          createdAt: '2026-12-31T08:01:01.000Z',
          updatedAt: '2026-12-31T08:01:02.000Z',
        },
        {
          id: '60000000-0000-4000-8000-000000000005',
          taskId: taskRegenId,
          role: 'user',
          status: 'completed',
          content: 'Question one',
          createdAt: '2026-12-31T08:02:00.000Z',
          updatedAt: '2026-12-31T08:02:00.000Z',
        },
        {
          id: '60000000-0000-4000-8000-000000000006',
          taskId: taskRegenId,
          role: 'assistant',
          status: 'completed',
          content: 'Regenerated answer',
          createdAt: '2026-12-31T08:02:01.000Z',
          updatedAt: '2026-12-31T08:02:02.000Z',
        },
      ],
      tasks: [
        {
          id: taskInterruptedId,
          clientRequestId: '70000000-0000-4000-8000-000000000001',
          action: 'send',
          relatedTaskId: null,
          status: 'interrupted',
          reasonCode: 'PROCESS_RESTART',
          terminationCategory: 'restart',
          modelId: null,
          modelDisplayName: null,
          providerName: null,
          modelCallsUsed: 2,
          durationMs: 1200,
          errorCode: 'PROCESS_RESTART',
          errorMessageKey: 'task.interrupted',
          usage: {
            usageAvailable: false,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            currency: null,
            estimatedCost: null,
          },
          acceptedAt: '2026-12-31T08:00:00.000Z',
          startedAt: '2026-12-31T08:00:01.000Z',
          finishedAt: '2026-12-31T08:00:02.000Z',
        },
        {
          id: taskSecurityId,
          clientRequestId: '70000000-0000-4000-8000-000000000002',
          action: 'send',
          relatedTaskId: null,
          status: 'failed',
          reasonCode: 'MODEL_ACCESS_REVOKED',
          terminationCategory: 'security',
          modelId: null,
          modelDisplayName: null,
          providerName: null,
          modelCallsUsed: 1,
          durationMs: 500,
          errorCode: 'MODEL_ACCESS_REVOKED',
          errorMessageKey: 'task.modelAccessRevoked',
          usage: {
            usageAvailable: false,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            currency: null,
            estimatedCost: null,
          },
          acceptedAt: '2026-12-31T08:01:00.000Z',
          startedAt: '2026-12-31T08:01:01.000Z',
          finishedAt: '2026-12-31T08:01:02.000Z',
        },
        {
          id: taskRegenId,
          clientRequestId: '70000000-0000-4000-8000-000000000003',
          action: 'regenerate',
          relatedTaskId: taskInterruptedId,
          status: 'succeeded',
          reasonCode: null,
          terminationCategory: 'normal',
          modelId: null,
          modelDisplayName: null,
          providerName: null,
          modelCallsUsed: 1,
          durationMs: 400,
          errorCode: null,
          errorMessageKey: null,
          usage: {
            usageAvailable: false,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            currency: null,
            estimatedCost: null,
          },
          acceptedAt: '2026-12-31T08:02:00.000Z',
          startedAt: '2026-12-31T08:02:01.000Z',
          finishedAt: '2026-12-31T08:02:02.000Z',
        },
      ],
      lastModelId: null,
      lastRecipient: null,
      contextStartTaskId: null,
    });

    const submitSpy = vi.spyOn(conversationsApi, 'submitTask').mockResolvedValue({
      receipt: {
        conversationId: CONV_1.id,
        clientRequestId: '80000000-0000-4000-8000-000000000001',
        taskId: '80000000-0000-4000-8000-000000000002',
        acceptedAt: '2026-12-31T08:05:00.000Z',
        status: 'accepted',
        action: 'continue',
        reasonCode: null,
      },
      replayed: false,
    });

    renderWithRouter(`/workspace/${CONV_1.id}`);
    await screen.findByText('Partial safe output');

    // Distinct action & retry badges visible
    expect(screen.getAllByText('Follow-up')).toHaveLength(2);
    expect(screen.getAllByText('Regenerate').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Model retry (2 calls)')).toBeInTheDocument();
    expect(screen.getByText(`Related task ${taskInterruptedId.slice(0, 8)}`)).toBeInTheDocument();
    expect(screen.getByText('Task interrupted')).toBeInTheDocument();

    // Only ONE Continue button exists (the security-terminated task must NOT offer Continue)
    const continueButtons = screen.getAllByRole('button', { name: 'Continue' });
    expect(continueButtons).toHaveLength(1);

    fireEvent.click(continueButtons[0]!);
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1);
    });
    const contCall = submitSpy.mock.calls[0]![1];
    expect(contCall.action).toBe('continue');
    expect(contCall.relatedTaskId).toBe(taskInterruptedId);
    expect(contCall.clientRequestId).not.toBe('70000000-0000-4000-8000-000000000001');

    // Click Regenerate on the first (interrupted) task card
    const regenButtons = screen.getAllByRole('button', { name: 'Regenerate' });
    fireEvent.click(regenButtons[0]!);
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(2);
    });
    const regenCall = submitSpy.mock.calls[1]![1];
    expect(regenCall.action).toBe('regenerate');
    expect(regenCall.relatedTaskId).toBe(taskInterruptedId);
    expect(regenCall.content).toBe('Question one');
    expect(regenCall.clientRequestId).not.toBe(contCall.clientRequestId);
  });
});
