import { DEFAULT_LOCALE, normalizeLocale, type Locale } from '@abi/shared';

let defaultLocaleResolver: (() => Locale) | null = null;

/**
 * Registers a synchronous resolver for the cached instance default locale.
 * Keeps `core/http` decoupled from business modules (`system/settings`).
 */
export function setDefaultLocaleResolver(resolver: (() => Locale) | null): void {
  defaultLocaleResolver = resolver;
}

export function resolveInstanceDefaultLocale(): Locale {
  const resolved = defaultLocaleResolver?.();
  return normalizeLocale(resolved) ?? DEFAULT_LOCALE;
}
