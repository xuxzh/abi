import type { ConversationDetail, TaskReceipt } from '@abi/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAppLocale } from '@/i18n';
import { ApiClientError } from '@/lib/http';
import { clearSessionAndCaches, useAuthStore } from '@/stores/auth-store';
import { ConversationWorkbenchPage } from './ConversationWorkbenchPage';
import { useConversationStore } from './conversation-store';
import * as conversationsApi from './conversations-api';
import {
  PENDING_SUBMISSION_STORAGE_KEY,
  clearPendingSubmission,
  readPendingSubmission,
  writePendingSubmission,
} from './pending-recovery-storage';

const USER_1 = '00000000-0000-4000-8000-000000000001';
const USER_2 = '00000000-0000-4000-8000-000000000002';
const CONV_1_ID = '11111111-1111-4111-8111-111111111111';
const REQ_1_ID = '22222222-2222-4222-8222-222222222222';
const TASK_1_ID = '33333333-3333-4333-8333-333333333333';

const CONV_1: ConversationDetail = {
  id: CONV_1_ID,
  clientCreationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  title: 'Recovery Chat',
  status: 'active',
  lastActivityAt: '2026-12-31T08:00:00.000Z',
  createdAt: '2026-12-31T08:00:00.000Z',
  updatedAt: '2026-12-31T08:00:00.000Z',
};

const RECEIPT_1: TaskReceipt = {
  conversationId: CONV_1_ID,
  clientRequestId: REQ_1_ID,
  taskId: TASK_1_ID,
  acceptedAt: '2026-12-31T08:01:00.000Z',
  status: 'accepted',
  action: 'send',
  reasonCode: null,
};

function renderConversation(conversationId: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rootRoute = createRootRoute();
  const route = createRoute({
    getParentRoute: () => rootRoute,
    path: '/workspace/$conversationId',
    component: () => <ConversationWorkbenchPage conversationId={conversationId} />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [`/workspace/${conversationId}`] }),
  });

  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  };
}

describe('Receipt loss recovery & atomic request seal (M3-7)', () => {
  beforeEach(async () => {
    await setAppLocale('en');
    window.sessionStorage.clear();
    useConversationStore.getState().reset();
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 'memory-token',
      sessionId: 'sess-1',
      sessionGeneration: 1,
      user: {
        id: USER_1,
        username: 'alice',
        displayName: 'Alice',
        email: null,
        locale: 'en',
        status: 'active',
        roles: [
          {
            id: 'a1b00000-0000-4000-8000-000000000002',
            code: 'creator',
            name: 'Creator',
            isBuiltin: true,
          },
        ],
        permissions: ['chat.use'],
      },
    });
    vi.spyOn(conversationsApi, 'fetchConversations').mockResolvedValue({
      items: [CONV_1],
      total: 1,
      page: 1,
      pageSize: 50,
    });
    vi.spyOn(conversationsApi, 'fetchConversationDetail').mockResolvedValue(CONV_1);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    clearPendingSubmission();
    window.sessionStorage.clear();
    useConversationStore.getState().reset();
  });

  it('persists only IDs and lastEventSeq in sessionStorage and clears on user mismatch or logout', () => {
    writePendingSubmission({
      userId: USER_1,
      clientCreationId: null,
      conversationId: CONV_1_ID,
      clientRequestId: REQ_1_ID,
      taskId: null,
      lastEventSeq: 0,
    });

    const raw = window.sessionStorage.getItem(PENDING_SUBMISSION_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      'clientCreationId',
      'clientRequestId',
      'conversationId',
      'lastEventSeq',
      'taskId',
      'userId',
    ]);

    // Switching user clears stale record immediately on read.
    expect(readPendingSubmission(USER_2)).toBeNull();
    expect(window.sessionStorage.getItem(PENDING_SUBMISSION_STORAGE_KEY)).toBeNull();

    // Logout / session reset clears sessionStorage via registerFeatureStoreResetter.
    writePendingSubmission({
      userId: USER_1,
      clientCreationId: null,
      conversationId: CONV_1_ID,
      clientRequestId: REQ_1_ID,
      taskId: TASK_1_ID,
      lastEventSeq: 3,
    });
    const qc = new QueryClient();
    act(() => {
      clearSessionAndCaches(qc);
    });
    expect(window.sessionStorage.getItem(PENDING_SUBMISSION_STORAGE_KEY)).toBeNull();
    expect(useConversationStore.getState().pendingSubmission).toBeNull();
  });

  it('distinguishes not_found, sealed, accepted, and network_error without auto-rotating ID', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          errorCode: 'NOT_FOUND',
          messageKey: 'task.notFound',
          message: 'Task or receipt not found',
          timestamp: '2026-12-31T08:01:00.000Z',
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    expect(await conversationsApi.lookupTaskReceipt(CONV_1_ID, REQ_1_ID)).toEqual({
      status: 'not_found',
    });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          errorCode: 'CONFLICT',
          messageKey: 'task.requestSealed',
          message: 'Sealed',
          timestamp: '2026-12-31T08:01:00.000Z',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    expect(await conversationsApi.lookupTaskReceipt(CONV_1_ID, REQ_1_ID)).toEqual({
      status: 'sealed',
    });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          code: 0,
          data: RECEIPT_1,
          timestamp: '2026-12-31T08:01:00.000Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    expect(await conversationsApi.lookupTaskReceipt(CONV_1_ID, REQ_1_ID)).toEqual({
      status: 'accepted',
      receipt: RECEIPT_1,
    });

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const netResult = await conversationsApi.lookupTaskReceipt(CONV_1_ID, REQ_1_ID);
    expect(netResult.status).toBe('network_error');
  });

  it('keeps the original request ID on seal response loss and only allows clearing after seal is confirmed', async () => {
    writePendingSubmission({
      userId: USER_1,
      clientCreationId: null,
      conversationId: CONV_1_ID,
      clientRequestId: REQ_1_ID,
      taskId: null,
      lastEventSeq: null,
    });

    const sealSpy = vi
      .spyOn(conversationsApi, 'sealTaskRequest')
      .mockRejectedValueOnce(new ApiClientError('Network dropped', 0))
      .mockResolvedValueOnce({
        status: 'sealed',
        conversationId: CONV_1_ID,
        clientRequestId: REQ_1_ID,
        sealedAt: '2026-12-31T08:02:00.000Z',
        receipt: null,
      });

    renderConversation(CONV_1_ID);

    await screen.findByText(/Pending request recovery/);
    expect(screen.getByText(new RegExp(REQ_1_ID))).toBeInTheDocument();

    // First seal attempt loses response -> must keep same ID and warn user.
    fireEvent.click(screen.getByRole('button', { name: 'Abandon & seal' }));
    await screen.findByText(/Seal response lost or failed/);
    expect(window.sessionStorage.getItem(PENDING_SUBMISSION_STORAGE_KEY)).toContain(REQ_1_ID);
    expect(screen.queryByRole('button', { name: 'Confirm & start new input' })).not.toBeInTheDocument();

    // Retry seal with same ID -> server confirms sealed -> user can now clear and start new input.
    fireEvent.click(screen.getByRole('button', { name: 'Abandon & seal' }));
    const confirmBtn = await screen.findByRole('button', { name: 'Confirm & start new input' });
    expect(sealSpy).toHaveBeenNthCalledWith(1, CONV_1_ID, REQ_1_ID);
    expect(sealSpy).toHaveBeenNthCalledWith(2, CONV_1_ID, REQ_1_ID);

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(window.sessionStorage.getItem(PENDING_SUBMISSION_STORAGE_KEY)).toBeNull();
    });
  });

  it('recovers original taskId when seal races behind admission and returns accepted', async () => {
    writePendingSubmission({
      userId: USER_1,
      clientCreationId: null,
      conversationId: CONV_1_ID,
      clientRequestId: REQ_1_ID,
      taskId: null,
      lastEventSeq: null,
    });

    vi.spyOn(conversationsApi, 'sealTaskRequest').mockResolvedValueOnce({
      status: 'accepted',
      receipt: RECEIPT_1,
      sealedAt: null,
    });

    renderConversation(CONV_1_ID);
    await screen.findByText(/Pending request recovery/);

    fireEvent.click(screen.getByRole('button', { name: 'Abandon & seal' }));
    await screen.findByText(/Accepted: original task recovered/);
    expect(screen.getByText(new RegExp(TASK_1_ID))).toBeInTheDocument();
    expect(window.sessionStorage.getItem(PENDING_SUBMISSION_STORAGE_KEY)).toContain(TASK_1_ID);
  });
});
