import type { Locale } from '@abi/shared';
import { create } from 'zustand';
import { getActiveLocale, resetAppLocaleToFallback, setAppLocale } from '@/i18n';
import { registerFeatureStoreResetter } from './session-reset';

export interface UiState {
  locale: Locale;
  sidebarCollapsed: boolean;
  setLocale: (locale: Locale) => Promise<void>;
  resetLocaleToDefault: () => Promise<void>;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
}

export const useUiStore = create<UiState>((set) => ({
  locale: getActiveLocale(),
  sidebarCollapsed: false,
  setLocale: async (locale) => {
    await setAppLocale(locale);
    set({ locale });
  },
  resetLocaleToDefault: async () => {
    const fallback = await resetAppLocaleToFallback();
    set({ locale: fallback });
  },
  toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
  setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
}));

registerFeatureStoreResetter(() => {
  useUiStore.setState({ sidebarCollapsed: false });
});
