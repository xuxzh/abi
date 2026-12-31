import { DEFAULT_LOCALE, type Locale } from '@abi/shared';
import { create } from 'zustand';
import { getActiveLocale, resetAppLocaleToFallback, setAppLocale } from '@/i18n';
import { registerFeatureStoreResetter } from './session-reset';

export interface UiState {
  locale: Locale;
  instanceDefaultLocale: Locale;
  sidebarCollapsed: boolean;
  setLocale: (locale: Locale) => Promise<void>;
  setInstanceDefaultLocale: (locale: Locale) => void;
  resetLocaleToDefault: (instanceDefaultLocale?: Locale) => Promise<void>;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
}

export const useUiStore = create<UiState>((set, get) => ({
  locale: getActiveLocale(),
  instanceDefaultLocale: DEFAULT_LOCALE,
  sidebarCollapsed: false,
  setLocale: async (locale) => {
    await setAppLocale(locale);
    set({ locale });
  },
  setInstanceDefaultLocale: (locale) => {
    set({ instanceDefaultLocale: locale });
  },
  resetLocaleToDefault: async (instanceDefaultLocale) => {
    const targetDefault = instanceDefaultLocale ?? get().instanceDefaultLocale;
    const fallback = await resetAppLocaleToFallback(targetDefault);
    set({ locale: fallback, instanceDefaultLocale: targetDefault });
  },
  toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
  setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
}));

registerFeatureStoreResetter(() => {
  useUiStore.setState({ sidebarCollapsed: false });
});
