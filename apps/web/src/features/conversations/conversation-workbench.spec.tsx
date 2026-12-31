import type { ConversationDetail } from '@abi/shared';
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
});
