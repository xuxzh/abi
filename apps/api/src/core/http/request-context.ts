import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { DEFAULT_LOCALE, type Locale } from '@abi/shared';

export interface TraceContext {
  readonly traceId: string;
}

export interface LocaleContext {
  locale: Locale;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();
const requestStorage = new AsyncLocalStorage<object>();
const localeStorage = new AsyncLocalStorage<LocaleContext>();

export function runWithTraceId<T>(traceId: string, fn: () => T): T {
  return traceStorage.run({ traceId }, fn);
}

export function currentTraceId(): string | undefined {
  return traceStorage.getStore()?.traceId;
}

export function newTraceId(): string {
  return randomUUID();
}

export function runWithLocale<T>(locale: Locale, fn: () => T): T {
  return localeStorage.run({ locale }, fn);
}

export function currentLocale(): Locale | undefined {
  return localeStorage.getStore()?.locale;
}

export function setRequestLocale(locale: Locale): void {
  const store = localeStorage.getStore();
  if (store) {
    store.locale = locale;
  }
}

export function currentLocaleOrDefault(): Locale {
  return localeStorage.getStore()?.locale ?? DEFAULT_LOCALE;
}

/**
 * Stores the server-owned request object identity for the current async execution chain.
 * Never use client-supplied traceId or headers as request identity.
 */
export function runWithRequest<T>(request: object, fn: () => T): T {
  return requestStorage.run(request, fn);
}

export function currentRequest(): object | undefined {
  return requestStorage.getStore();
}
