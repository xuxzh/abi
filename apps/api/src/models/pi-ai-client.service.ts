import {
  normalizeProviderBaseUrl,
  type ModelProviderAuthMode,
  type ModelProviderProtocol,
} from '@abi/shared';
import {
  normalizeContext,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type Usage,
} from '@earendil-works/pi-ai';
import { stream as streamAnthropicMessages } from '@earendil-works/pi-ai/api/anthropic-messages';
import { stream as streamOpenAiCompletions } from '@earendil-works/pi-ai/api/openai-completions';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  ModelOutboundGuardService,
  sanitizeOutboundExtraHeaders,
} from './model-outbound-guard.service.js';
import { isPreConnectNetworkError } from './model-retry-policy.js';

export interface PiAiInvocationTarget {
  readonly providerId: string;
  readonly modelId: string;
  readonly protocol: ModelProviderProtocol;
  readonly baseUrl: string;
  readonly authMode: ModelProviderAuthMode;
  readonly apiKey?: string;
  readonly extraHeaders?: Record<string, string>;
  readonly allowPrivateHttp: boolean;
  readonly upstreamModelId: string;
  readonly displayName: string;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
}

export interface PiAiStreamOptions {
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
  readonly onResponseStatus?: (statusCode: number) => void;
}

export interface PiAiStreamHandle {
  readonly stream: AssistantMessageEventStream;
  readonly isUpstreamClosed: () => boolean;
  readonly getConnectedAddress: () => string | null;
  readonly getLastHttpStatus: () => number | null;
  readonly getRetryAfterHeader: () => string | null;
  readonly getRequestCount: () => number;
  readonly isPreConnectFailure: () => boolean;
  readonly hasReceivedResponse: () => boolean;
  readonly waitForUpstreamClose: (timeoutMs: number) => Promise<boolean>;
}

const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
} as const;

export function hasReportedUsage(usage: Usage | undefined | null): boolean {
  if (!usage) return false;
  return (
    (usage.input ?? 0) > 0 ||
    (usage.output ?? 0) > 0 ||
    (usage.cacheRead ?? 0) > 0 ||
    (usage.cacheWrite ?? 0) > 0 ||
    (usage.totalTokens ?? 0) > 0
  );
}

export function sanitizePiAiErrorCode(
  rawError: unknown,
  fallbackStatus: number | null = null,
): string {
  if (rawError instanceof BadRequestException) {
    const resp = rawError.getResponse();
    if (resp && typeof resp === 'object' && 'messageKey' in resp) {
      const key = (resp as { messageKey?: unknown }).messageKey;
      if (typeof key === 'string' && key.length > 0 && key.length <= 64) {
        return key;
      }
    }
  }

  if (fallbackStatus !== null && fallbackStatus >= 400 && fallbackStatus < 600) {
    return `HTTP_${fallbackStatus}`;
  }

  const message =
    typeof rawError === 'string'
      ? rawError
      : rawError instanceof Error
        ? rawError.message
        : '';
  const name = rawError instanceof Error ? rawError.name : '';

  if (name === 'AbortError' || /\baborted\b/i.test(message)) {
    return 'ABORTED';
  }
  if (/timeout|timed out/i.test(message)) {
    return 'TIMEOUT';
  }

  const statusMatch = /\b([45]\d{2})\b/.exec(message);
  if (statusMatch?.[1]) {
    return `HTTP_${statusMatch[1]}`;
  }

  if (/redirect/i.test(message)) {
    return 'modelProvider.redirectBlocked';
  }
  if (/tls|certificate|ssl/i.test(message)) {
    return 'modelProvider.tlsFailed';
  }
  if (/econnrefused|enotfound|fetch failed|network/i.test(message)) {
    return 'modelProvider.connectionFailed';
  }
  if (/auth|unauthorized|invalid api key|401/i.test(message)) {
    return 'HTTP_401';
  }
  if (/rate.?limit|429/i.test(message)) {
    return 'HTTP_429';
  }

  return 'UPSTREAM_ERROR';
}

@Injectable()
export class PiAiClientService {
  constructor(
    @Inject(ModelOutboundGuardService) private readonly outboundGuard: ModelOutboundGuardService,
  ) {}

  stream(
    target: PiAiInvocationTarget,
    context: Context,
    options: PiAiStreamOptions,
  ): PiAiStreamHandle {
    const normalizedBaseUrl = normalizeProviderBaseUrl(target.baseUrl);
    const extraHeaders = target.extraHeaders
      ? sanitizeOutboundExtraHeaders(target.extraHeaders)
      : undefined;

    let upstreamClosed = false;
    let connectedAddress: string | null = null;
    let lastHttpStatus: number | null = null;
    let retryAfterHeader: string | null = null;
    let receivedResponse = false;
    let preConnectFailure = false;
    let requestCount = 0;
    const closeWaiters: Array<() => void> = [];

    const markUpstreamClosed = () => {
      if (upstreamClosed) return;
      upstreamClosed = true;
      for (const resolve of closeWaiters.splice(0, closeWaiters.length)) {
        resolve();
      }
    };

    const baseSafeFetch = this.outboundGuard.createSafeFetch({
      baseUrl: normalizedBaseUrl,
      allowPrivateHttp: target.allowPrivateHttp,
      timeoutMs: options.timeoutMs,
      onConnected: (addr) => {
        connectedAddress = addr;
      },
      onUpstreamClose: markUpstreamClosed,
    });

    const safeFetch: typeof globalThis.fetch = async (input, init) => {
      requestCount += 1;
      try {
        let response: Response;
        if (target.authMode === 'none') {
          const headers = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
          );
          headers.delete('authorization');
          headers.delete('x-api-key');
          response = await baseSafeFetch(input, { ...init, headers });
        } else {
          response = await baseSafeFetch(input, init);
        }
        receivedResponse = true;
        lastHttpStatus = response.status;
        retryAfterHeader = response.headers.get('retry-after');
        return response;
      } catch (error) {
        if (!receivedResponse && isPreConnectNetworkError(error)) {
          preConnectFailure = true;
        }
        throw error;
      }
    };

    const normalizedContext = normalizeContext(context);
    const commonOptions = {
      maxTokens: Math.min(options.maxTokens, target.maxOutputTokens),
      timeoutMs: options.timeoutMs,
      maxRetries: 0,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(extraHeaders && Object.keys(extraHeaders).length > 0 ? { headers: extraHeaders } : {}),
      fetch: safeFetch,
      onResponse: (response: { status: number; headers: Record<string, string> }) => {
        receivedResponse = true;
        lastHttpStatus = response.status;
        const headerRetryAfter =
          response.headers['retry-after'] ?? response.headers['Retry-After'];
        if (typeof headerRetryAfter === 'string' && headerRetryAfter.length > 0) {
          retryAfterHeader = headerRetryAfter;
        }
        options.onResponseStatus?.(response.status);
      },
    };

    let eventStream: AssistantMessageEventStream;

    if (target.protocol === 'anthropic_messages') {
      const piModel: Model<'anthropic-messages'> = {
        id: target.upstreamModelId,
        name: target.displayName,
        api: 'anthropic-messages',
        provider: target.providerId,
        baseUrl: normalizedBaseUrl,
        input: ['text'],
        reasoning: false,
        cost: ZERO_COST,
        contextWindow: target.contextWindowTokens,
        maxTokens: target.maxOutputTokens,
      };
      eventStream = streamAnthropicMessages(piModel, normalizedContext, {
        ...commonOptions,
        apiKey: target.authMode === 'api_key' && target.apiKey ? target.apiKey : 'abi-no-auth',
        claudeCodeToolNames: false,
      });
    } else {
      const piModel: Model<'openai-completions'> = {
        id: target.upstreamModelId,
        name: target.displayName,
        api: 'openai-completions',
        provider: target.providerId,
        baseUrl: normalizedBaseUrl,
        input: ['text'],
        reasoning: false,
        cost: ZERO_COST,
        contextWindow: target.contextWindowTokens,
        maxTokens: target.maxOutputTokens,
        compat: {
          supportsUsageInStreaming: true,
          supportsStore: false,
          supportsDeveloperRole: false,
        },
      };
      eventStream = streamOpenAiCompletions(piModel, normalizedContext, {
        ...commonOptions,
        apiKey: target.authMode === 'api_key' && target.apiKey ? target.apiKey : 'abi-no-auth',
      });
    }

    return {
      stream: eventStream,
      isUpstreamClosed: () => upstreamClosed,
      getConnectedAddress: () => connectedAddress,
      getLastHttpStatus: () => lastHttpStatus,
      getRetryAfterHeader: () => retryAfterHeader,
      getRequestCount: () => requestCount,
      isPreConnectFailure: () => preConnectFailure,
      hasReceivedResponse: () => receivedResponse,
      waitForUpstreamClose: (timeoutMs: number) => {
        if (upstreamClosed) return Promise.resolve(true);
        return new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            resolve(upstreamClosed);
          }, timeoutMs);
          closeWaiters.push(() => {
            clearTimeout(timer);
            resolve(true);
          });
        });
      },
    };
  }
}
