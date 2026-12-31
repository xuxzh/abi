import {
  DEFAULT_LOCALE,
  normalizeLocale,
  resolveLocale,
  type Locale,
} from '@abi/shared';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { WEB_I18N_NAMESPACES, WEB_I18N_RESOURCES } from './resources';

export const LOCALE_STORAGE_KEY = 'abi-locale';

function readStoredLocale(): Locale | null {
  try {
    return normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function hasExplicitStoredLocale(): boolean {
  return readStoredLocale() !== null;
}

function writeStoredLocale(locale: Locale): void {
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage access failures in restricted browser environments.
  }
}

function clearStoredLocale(): void {
  try {
    window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  } catch {
    // Ignore storage access failures in restricted browser environments.
  }
}

function syncDocumentLang(locale: Locale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

export function resolveFallbackLocale(instanceDefaultLocale: Locale = DEFAULT_LOCALE): Locale {
  const browserLang = typeof navigator !== 'undefined' ? navigator.language : undefined;
  return resolveLocale({
    acceptLanguage: browserLang,
    instanceDefaultLocale,
  });
}

export function detectInitialLocale(): Locale {
  const stored = readStoredLocale();
  const browserLang = typeof navigator !== 'undefined' ? navigator.language : undefined;
  return resolveLocale({
    userLocale: stored,
    acceptLanguage: browserLang,
    instanceDefaultLocale: DEFAULT_LOCALE,
  });
}

export const i18n = i18next.createInstance();

const initialLocale = detectInitialLocale();
syncDocumentLang(initialLocale);

void i18n.use(initReactI18next).init({
  resources: WEB_I18N_RESOURCES,
  lng: initialLocale,
  fallbackLng: DEFAULT_LOCALE,
  defaultNS: 'common',
  ns: [...WEB_I18N_NAMESPACES],
  interpolation: {
    escapeValue: false,
  },
  react: {
    useSuspense: false,
  },
});

export function getActiveLocale(): Locale {
  return normalizeLocale(i18n.language) ?? DEFAULT_LOCALE;
}

export async function setAppLocale(locale: Locale): Promise<void> {
  writeStoredLocale(locale);
  syncDocumentLang(locale);
  await i18n.changeLanguage(locale);
}

export async function resetAppLocaleToFallback(
  instanceDefaultLocale: Locale = DEFAULT_LOCALE,
): Promise<Locale> {
  clearStoredLocale();
  const fallback = resolveFallbackLocale(instanceDefaultLocale);
  syncDocumentLang(fallback);
  await i18n.changeLanguage(fallback);
  return fallback;
}
