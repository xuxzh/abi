/**
 * Cross-tab session coordination (M3 Q42).
 *
 * - Web Locks serialize concurrent refresh requests across tabs so the browser's
 *   shared HttpOnly refresh cookie is never rotated simultaneously by two tabs.
 * - BroadcastChannel notifies other tabs of identity lifecycle changes ONLY.
 *   Never broadcast access tokens, refresh tokens, cookies, user profiles, or message content.
 */

export const AUTH_BROADCAST_CHANNEL_NAME = 'abi.auth.v1';
export const AUTH_REFRESH_LOCK_NAME = 'abi-auth-refresh';

export type AuthIdentityChangeReason = 'login' | 'reauth' | 'user_switch' | 'password_change';

export type AuthBroadcastMessage =
  | {
      readonly type: 'logout';
      readonly at: number;
      readonly senderId?: string;
    }
  | {
      readonly type: 'identity_changed';
      readonly reason: AuthIdentityChangeReason;
      readonly userId: string;
      readonly sessionId: string;
      readonly at: number;
      readonly senderId?: string;
    }
  | {
      readonly type: 'session_refreshed';
      readonly userId: string;
      readonly sessionId: string;
      readonly at: number;
      readonly senderId?: string;
    };

const TAB_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;

function isValidAuthBroadcastMessage(value: unknown): value is AuthBroadcastMessage {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.at !== 'number') {
    return false;
  }
  if (candidate.type === 'logout') {
    return true;
  }
  if (candidate.type === 'session_refreshed') {
    return typeof candidate.userId === 'string' && typeof candidate.sessionId === 'string';
  }
  if (candidate.type === 'identity_changed') {
    return (
      typeof candidate.userId === 'string' &&
      typeof candidate.sessionId === 'string' &&
      (candidate.reason === 'login' ||
        candidate.reason === 'reauth' ||
        candidate.reason === 'user_switch' ||
        candidate.reason === 'password_change')
    );
  }
  return false;
}

function postAuthMessage(message: AuthBroadcastMessage): void {
  if (typeof BroadcastChannel === 'undefined') {
    return;
  }
  try {
    const channel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL_NAME);
    channel.postMessage({ ...message, senderId: TAB_ID });
    channel.close();
  } catch {
    // Ignore environments where BroadcastChannel is blocked or unavailable.
  }
}

export function broadcastAuthLogout(): void {
  postAuthMessage({ type: 'logout', at: Date.now() });
}

export function broadcastAuthIdentityChanged(
  reason: AuthIdentityChangeReason,
  userId: string,
  sessionId: string,
): void {
  postAuthMessage({
    type: 'identity_changed',
    reason,
    userId,
    sessionId,
    at: Date.now(),
  });
}

export function broadcastAuthSessionRefreshed(userId: string, sessionId: string): void {
  postAuthMessage({
    type: 'session_refreshed',
    userId,
    sessionId,
    at: Date.now(),
  });
}

export function subscribeAuthSync(handler: (message: AuthBroadcastMessage) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') {
    return () => {};
  }
  let channel: BroadcastChannel | null = null;
  try {
    channel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL_NAME);
    channel.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (isValidAuthBroadcastMessage(event.data) && event.data.senderId !== TAB_ID) {
        handler(event.data);
      }
    });
  } catch {
    return () => {};
  }

  return () => {
    channel?.close();
  };
}

interface NavigatorLocksLike {
  request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
}

function getNavigatorLocks(): NavigatorLocksLike | null {
  if (typeof navigator === 'undefined') {
    return null;
  }
  const nav = navigator as Navigator & { locks?: NavigatorLocksLike };
  if (nav.locks && typeof nav.locks.request === 'function') {
    return nav.locks;
  }
  return null;
}

export async function runWithCrossTabRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = getNavigatorLocks();
  if (!locks) {
    return fn();
  }
  return locks.request(AUTH_REFRESH_LOCK_NAME, () => fn());
}
