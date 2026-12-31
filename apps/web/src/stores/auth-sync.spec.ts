import {
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
} from '@abi/shared';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshSessionSingleFlight } from '@/lib/http';
import {
  registerFeatureStoreResetter,
  useAuthStore,
} from '@/stores/auth-store';
import {
  AUTH_BROADCAST_CHANNEL_NAME,
  AUTH_REFRESH_LOCK_NAME,
  broadcastAuthIdentityChanged,
  broadcastAuthLogout,
  broadcastAuthSessionRefreshed,
  runWithCrossTabRefreshLock,
  subscribeAuthSync,
  type AuthBroadcastMessage,
} from '@/stores/auth-sync';

const USER_A: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'alice',
  displayName: 'Alice',
  email: 'alice@example.com',
  status: 'active',
  locale: null,
  roles: [
    {
      id: 'a1b00000-0000-4000-8000-000000000001',
      code: 'admin',
      name: 'Admin',
      isBuiltin: true,
    },
  ],
  permissions: ['chat.use', 'page.view'],
};

const SID_1 = '33333333-3333-4333-8333-333333333331';
const SID_2 = '33333333-3333-4333-8333-333333333332';

function makeAuth(accessToken: string, sessionId = SID_1, user: AuthUser = USER_A): AuthTokenResponse {
  return {
    accessToken,
    expiresIn: 900,
    sessionId,
    user,
  };
}

class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>();
  readonly name: string;
  private readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

  constructor(name: string) {
    this.name = name;
    let set = MockBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      MockBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent<unknown>) => void): void {
    if (type === 'message') {
      this.listeners.add(listener);
    }
  }

  postMessage(data: unknown): void {
    const peers = MockBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer === this) continue;
      for (const listener of peer.listeners) {
        listener(new MessageEvent('message', { data }));
      }
    }
  }

  close(): void {
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

describe('M3-1 (Q42) multi-tab auth sync, Web Locks & cache lifetime', () => {
  const originalBroadcastChannel = globalThis.BroadcastChannel;
  const originalLocks = (navigator as Navigator & { locks?: unknown }).locks;

  beforeEach(() => {
    MockBroadcastChannel.channels.clear();
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      value: MockBroadcastChannel,
      configurable: true,
    });
    useAuthStore.setState({
      status: 'booting',
      accessToken: null,
      user: null,
      sessionId: null,
      capabilities: null,
      capabilitiesLoaded: false,
      forbiddenNotice: null,
      sessionGeneration: 0,
      sessionExpiredNotice: false,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      value: originalBroadcastChannel,
      configurable: true,
    });
    Object.defineProperty(navigator, 'locks', {
      value: originalLocks,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  it('preserves query cache, capabilities, feature stores, and sessionGeneration across normal refresh with stable sid', () => {
    const queryClient = new QueryClient();
    const resetSpy = vi.fn();
    const unregister = registerFeatureStoreResetter(resetSpy);
    try {
      useAuthStore.getState().applyAuthSession(makeAuth('token-1', SID_1), queryClient);
      useAuthStore.getState().setCapabilities(projectNavigationCapabilities(USER_A.permissions));
      queryClient.setQueryData(['chat', 'conversations'], [{ id: 'c1' }]);

      const genBefore = useAuthStore.getState().sessionGeneration;
      useAuthStore.getState().applyAuthSession(makeAuth('token-2', SID_1), queryClient);

      expect(useAuthStore.getState().accessToken).toBe('token-2');
      expect(useAuthStore.getState().sessionId).toBe(SID_1);
      expect(useAuthStore.getState().sessionGeneration).toBe(genBefore);
      expect(useAuthStore.getState().capabilitiesLoaded).toBe(true);
      expect(queryClient.getQueryData(['chat', 'conversations'])).toEqual([{ id: 'c1' }]);
      expect(resetSpy).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it('clears caches, resets feature stores, and bumps sessionGeneration when sid changes for the same user (password change / re-login)', () => {
    const queryClient = new QueryClient();
    const resetSpy = vi.fn();
    const unregister = registerFeatureStoreResetter(resetSpy);
    try {
      useAuthStore.getState().applyAuthSession(makeAuth('token-1', SID_1), queryClient);
      useAuthStore.getState().setCapabilities(projectNavigationCapabilities(USER_A.permissions));
      queryClient.setQueryData(['chat', 'conversations'], [{ id: 'c1' }]);

      const genBefore = useAuthStore.getState().sessionGeneration;
      useAuthStore.getState().applyAuthSession(makeAuth('token-2', SID_2), queryClient);

      expect(useAuthStore.getState().accessToken).toBe('token-2');
      expect(useAuthStore.getState().sessionId).toBe(SID_2);
      expect(useAuthStore.getState().sessionGeneration).toBe(genBefore + 1);
      expect(useAuthStore.getState().capabilitiesLoaded).toBe(false);
      expect(queryClient.getQueryData(['chat', 'conversations'])).toBeUndefined();
      expect(resetSpy).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it('broadcasts only identity lifecycle markers without credentials or profile content and ignores self-tab echo', () => {
    const received: AuthBroadcastMessage[] = [];
    const posted: unknown[] = [];
    const unsubscribe = subscribeAuthSync((msg) => received.push(msg));
    const spyChannel = new MockBroadcastChannel(AUTH_BROADCAST_CHANNEL_NAME);
    spyChannel.addEventListener('message', (event) => posted.push(event.data));
    try {
      broadcastAuthSessionRefreshed(USER_A.id, SID_1);
      broadcastAuthIdentityChanged('password_change', USER_A.id, SID_2);
      broadcastAuthLogout();

      // Same-tab subscriber ignores its own tab's broadcasts.
      expect(received).toHaveLength(0);
      expect(posted).toHaveLength(3);

      for (const msg of posted) {
        const serialized = JSON.stringify(msg);
        expect(serialized).not.toContain('accessToken');
        expect(serialized).not.toContain('refreshToken');
        expect(serialized).not.toContain('alice@example.com');
        expect(serialized).not.toContain('Bearer');
      }
      expect(posted[0]).toMatchObject({ type: 'session_refreshed', userId: USER_A.id, sessionId: SID_1 });
      expect(posted[1]).toMatchObject({
        type: 'identity_changed',
        reason: 'password_change',
        userId: USER_A.id,
        sessionId: SID_2,
      });
      expect(posted[2]).toMatchObject({ type: 'logout' });
      expect(AUTH_BROADCAST_CHANNEL_NAME).toBe('abi.auth.v1');

      // Remote-tab message (different senderId) IS delivered to subscriber.
      spyChannel.postMessage({ type: 'logout', at: Date.now(), senderId: 'remote-tab-1' });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ type: 'logout' });
    } finally {
      spyChannel.close();
      unsubscribe();
    }
  });

  it('serializes refresh via Web Locks and skips network refresh if sessionGeneration changed while waiting', async () => {
    const order: string[] = [];
    const lockRequestSpy = vi.fn(async (name: string, fn: () => Promise<unknown>) => {
      expect(name).toBe(AUTH_REFRESH_LOCK_NAME);
      order.push('lock-enter');
      const result = await fn();
      order.push('lock-exit');
      return result;
    });

    Object.defineProperty(navigator, 'locks', {
      value: { request: lockRequestSpy },
      configurable: true,
    });

    const lockResult = await runWithCrossTabRefreshLock(async () => {
      order.push('work');
      return 42;
    });
    expect(lockResult).toBe(42);
    expect(order).toEqual(['lock-enter', 'work', 'lock-exit']);

    // If another tab logs out while waiting for the Web Lock, refreshSessionSingleFlight must abort without fetching.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    lockRequestSpy.mockImplementationOnce(async (_name, fn) => {
      useAuthStore.getState().clearSession({ nextStatus: 'unauthenticated' });
      return fn();
    });

    const refreshed = await refreshSessionSingleFlight({ silent: true });
    expect(refreshed).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
