import type { AuthTokenResponse, AuthUser, NavigationCapabilities } from '@abi/shared';
import type { QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { registerFeatureStoreResetter, resetFeatureStores } from './session-reset';
import { useUiStore } from './ui-store';

export { registerFeatureStoreResetter, resetFeatureStores };

export type AuthStatus = 'booting' | 'needs_setup' | 'unauthenticated' | 'authenticated';

export interface AuthState {
  readonly status: AuthStatus;
  readonly accessToken: string | null;
  readonly user: AuthUser | null;
  readonly sessionId: string | null;
  readonly capabilities: NavigationCapabilities | null;
  readonly capabilitiesLoaded: boolean;
  readonly forbiddenNotice: string | null;
  readonly sessionGeneration: number;
  readonly sessionExpiredNotice: boolean;
  setBooting: () => void;
  setNeedsSetup: () => void;
  setUnauthenticated: (options?: { readonly expiredNotice?: boolean }) => void;
  applyAuthSession: (payload: AuthTokenResponse, queryClient?: QueryClient) => void;
  updateUser: (user: AuthUser) => void;
  setCapabilities: (capabilities: NavigationCapabilities | null) => void;
  setForbiddenNotice: (message: string | null) => void;
  dismissForbiddenNotice: () => void;
  clearSession: (options?: {
    readonly nextStatus?: 'unauthenticated' | 'needs_setup';
    readonly expiredNotice?: boolean;
  }) => void;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  status: 'booting',
  accessToken: null,
  user: null,
  sessionId: null,
  capabilities: null,
  capabilitiesLoaded: false,
  forbiddenNotice: null,
  sessionGeneration: 0,
  sessionExpiredNotice: false,

  setBooting: () => {
    set({ status: 'booting' });
  },

  setNeedsSetup: () => {
    set((state) => ({
      status: 'needs_setup',
      accessToken: null,
      user: null,
      sessionId: null,
      capabilities: null,
      capabilitiesLoaded: false,
      forbiddenNotice: null,
      sessionExpiredNotice: false,
      sessionGeneration: state.user ? state.sessionGeneration + 1 : state.sessionGeneration,
    }));
  },

  setUnauthenticated: (options) => {
    set((state) => ({
      status: 'unauthenticated',
      accessToken: null,
      user: null,
      sessionId: null,
      capabilities: null,
      capabilitiesLoaded: false,
      forbiddenNotice: null,
      sessionExpiredNotice: Boolean(options?.expiredNotice),
      sessionGeneration: state.user ? state.sessionGeneration + 1 : state.sessionGeneration,
    }));
  },

  applyAuthSession: (payload, queryClient) => {
    const previous = get();
    const isUserSwitch = previous.user !== null && previous.user.id !== payload.user.id;
    const isSessionChange = previous.sessionId !== null && previous.sessionId !== payload.sessionId;
    const isIdentityChange = isUserSwitch || isSessionChange;
    const isNewAuth = previous.user === null;

    if (isIdentityChange) {
      void queryClient?.cancelQueries();
      queryClient?.clear();
      resetFeatureStores();
    }

    set((state) => ({
      status: 'authenticated',
      accessToken: payload.accessToken,
      user: payload.user,
      sessionId: payload.sessionId,
      capabilities: isIdentityChange || isNewAuth ? null : state.capabilities,
      capabilitiesLoaded: isIdentityChange || isNewAuth ? false : state.capabilitiesLoaded,
      forbiddenNotice: isIdentityChange || isNewAuth ? null : state.forbiddenNotice,
      sessionExpiredNotice: false,
      sessionGeneration: isIdentityChange ? state.sessionGeneration + 1 : state.sessionGeneration,
    }));

    if (payload.user.locale) {
      void useUiStore.getState().setLocale(payload.user.locale);
    } else if (isUserSwitch) {
      void useUiStore.getState().resetLocaleToDefault();
    }
  },

  updateUser: (user) => {
    set((state) => ({
      ...state,
      user,
    }));
    if (user.locale) {
      void useUiStore.getState().setLocale(user.locale);
    }
  },

  setCapabilities: (capabilities) => {
    set({
      capabilities,
      capabilitiesLoaded: true,
    });
  },

  setForbiddenNotice: (message) => {
    set({ forbiddenNotice: message });
  },

  dismissForbiddenNotice: () => {
    set({ forbiddenNotice: null });
  },

  clearSession: (options) => {
    set((state) => ({
      status: options?.nextStatus ?? 'unauthenticated',
      accessToken: null,
      user: null,
      sessionId: null,
      capabilities: null,
      capabilitiesLoaded: false,
      forbiddenNotice: null,
      sessionExpiredNotice: Boolean(options?.expiredNotice),
      sessionGeneration: state.sessionGeneration + 1,
    }));
  },
}));

export function clearSessionAndCaches(
  queryClient?: QueryClient,
  options?: {
    readonly nextStatus?: 'unauthenticated' | 'needs_setup';
    readonly expiredNotice?: boolean;
  },
): void {
  useAuthStore.getState().clearSession(options);
  void queryClient?.cancelQueries();
  queryClient?.clear();
  resetFeatureStores();
}
