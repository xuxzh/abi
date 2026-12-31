import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export interface TraceContext {
  readonly traceId: string;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();
const requestStorage = new AsyncLocalStorage<object>();

export function runWithTraceId<T>(traceId: string, fn: () => T): T {
  return traceStorage.run({ traceId }, fn);
}

export function currentTraceId(): string | undefined {
  return traceStorage.getStore()?.traceId;
}

export function newTraceId(): string {
  return randomUUID();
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
