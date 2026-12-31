import { randomUUID } from 'node:crypto';
import {
  MODEL_PROBE_MAX_CALLS,
  MODEL_PROBE_MAX_OUTPUT_TOKENS,
  MODEL_PROBE_TIMEOUT_MS,
  isModelChatReady,
  type ModelCurrency,
  type ModelProbeCancelResult,
  type ModelProbeItemResult,
  type ModelProbeStatus,
  type ModelProbeStreamingResult,
  type ModelProbeUsageResult,
  type ModelProviderAuthMode,
  type ModelProviderProtocol,
  type ModelProviderStatus,
  type ModelStatus,
  type RunModelCapabilityProbeRequest,
  type RunModelCapabilityProbeResponse,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { currentTraceId } from '../core/http/request-context.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ModelOutboundGuardService } from './model-outbound-guard.service.js';
import { ModelProbeRateLimiterService } from './model-probe-rate-limiter.service.js';
import { ModelSecretService } from './model-secret.service.js';
import { ModelUsageService } from './model-usage.service.js';
import {
  PiAiClientService,
  hasReportedUsage,
  sanitizePiAiErrorCode,
  type PiAiInvocationTarget,
} from './pi-ai-client.service.js';

interface ProbeModelDbRow {
  id: string;
  provider_id: string;
  provider_protocol: ModelProviderProtocol;
  provider_base_url: string;
  provider_auth_mode: ModelProviderAuthMode;
  provider_allow_private_http: boolean;
  provider_status: ModelProviderStatus;
  provider_config_version: number;
  upstream_model_id: string;
  display_name: string;
  context_window_tokens: number;
  max_output_tokens: number;
  currency: ModelCurrency;
  input_price_per_million: string | null;
  output_price_per_million: string | null;
  cache_read_price_per_million: string | null;
  cache_write_price_per_million: string | null;
  text_ready: boolean;
  streaming_ready: boolean;
  status: ModelStatus;
  config_version: number;
}

const PROBE_ECHO_TOOL = {
  name: 'abi_probe_echo',
  description: 'Side-effect-free synthetic capability probe tool that echoes a short token.',
  parameters: {
    type: 'object',
    properties: {
      value: { type: 'string', description: 'Short token string to echo back.' },
    },
    required: ['value'],
    additionalProperties: false,
  },
};

const TEXT_STREAMING_PROMPT = 'Reply with the single word OK.';
const TOOL_CALL_PROMPT = 'Call the tool abi_probe_echo with {"value":"ok"}.';
const CANCEL_PROBE_PROMPT = 'Write a numbered list from 1 to 50.';
const UPSTREAM_CLOSE_WAIT_MS = 800;
const CANCEL_TRIGGER_TIMEOUT_MS = 3_000;

@Injectable()
export class ModelCapabilityProbeService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(ModelSecretService) private readonly secretService: ModelSecretService,
    @Inject(ModelOutboundGuardService) private readonly outboundGuard: ModelOutboundGuardService,
    @Inject(PiAiClientService) private readonly piAiClient: PiAiClientService,
    @Inject(ModelProbeRateLimiterService)
    private readonly rateLimiter: ModelProbeRateLimiterService,
    @Inject(ModelUsageService) private readonly usageService: ModelUsageService,
    @Inject(AuditWriteService) private readonly auditWrite: AuditWriteService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private remainingMs(deadlineMs: number): number {
    return Math.max(0, deadlineMs - Date.now());
  }

  private async loadModelForProbe(modelId: string): Promise<ProbeModelDbRow> {
    const rows = await this.db.query<ProbeModelDbRow>(
      `SELECT
         m.id,
         m.provider_id,
         p.protocol AS provider_protocol,
         p.base_url AS provider_base_url,
         p.auth_mode AS provider_auth_mode,
         p.allow_private_http AS provider_allow_private_http,
         p.status AS provider_status,
         p.config_version AS provider_config_version,
         m.upstream_model_id,
         m.display_name,
         m.context_window_tokens,
         m.max_output_tokens,
         m.currency,
         m.input_price_per_million,
         m.output_price_per_million,
         m.cache_read_price_per_million,
         m.cache_write_price_per_million,
         m.text_ready,
         m.streaming_ready,
         m.status,
         m.config_version
       FROM abi_model m
       INNER JOIN abi_model_provider p ON p.id = m.provider_id
       WHERE m.id = $1`,
      [modelId],
    );
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'model.notFound',
      });
    }
    if (row.status === 'archived') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'model.archived',
      });
    }
    if (row.provider_status === 'archived') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'model.providerArchived',
      });
    }
    if (row.provider_status === 'disabled') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'model.probeProviderDisabled',
      });
    }
    if (row.status === 'disabled') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'model.probeModelDisabled',
      });
    }
    return row;
  }

  async runProbe(
    actorUserId: string,
    modelId: string,
    request: RunModelCapabilityProbeRequest = { includeCancelCheck: true },
    meta?: MutationAuditMeta,
  ): Promise<RunModelCapabilityProbeResponse> {
    const slot = await this.rateLimiter.acquireSlot(actorUserId);
    try {
      return await this.executeProbe(actorUserId, modelId, request, meta);
    } finally {
      slot.release();
    }
  }

  private async executeProbe(
    actorUserId: string,
    modelId: string,
    request: RunModelCapabilityProbeRequest,
    meta?: MutationAuditMeta,
  ): Promise<RunModelCapabilityProbeResponse> {
    const row = await this.loadModelForProbe(modelId);

    const validatedTarget = await this.outboundGuard.validateTarget({
      baseUrl: row.provider_base_url,
      allowPrivateHttp: row.provider_allow_private_http,
    });

    const extraHeaders = await this.secretService.loadDecryptedExtraHeaders(row.provider_id);
    let apiKey: string | undefined;
    if (row.provider_auth_mode === 'api_key') {
      const decrypted = await this.secretService.loadDecryptedSecret(row.provider_id, 'api_key');
      if (!decrypted) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.reenterCredentialsOnTargetChange',
        });
      }
      apiKey = decrypted;
    }

    const expectedProviderConfigVersion = row.provider_config_version;
    const expectedModelConfigVersion = row.config_version;

    const invocationTarget: PiAiInvocationTarget = {
      providerId: row.provider_id,
      modelId: row.id,
      protocol: row.provider_protocol,
      baseUrl: validatedTarget.normalizedBaseUrl,
      authMode: row.provider_auth_mode,
      apiKey,
      extraHeaders,
      allowPrivateHttp: row.provider_allow_private_http,
      upstreamModelId: row.upstream_model_id,
      displayName: row.display_name,
      contextWindowTokens: row.context_window_tokens,
      maxOutputTokens: row.max_output_tokens,
    };

    const probeId = randomUUID();
    const probeStartedAt = this.clock.now();
    const probeStartMs = Date.now();
    const deadlineMs = probeStartMs + MODEL_PROBE_TIMEOUT_MS;
    const perCallMaxTokens = Math.min(MODEL_PROBE_MAX_OUTPUT_TOKENS, row.max_output_tokens);

    const overallAbort = new AbortController();
    const overallTimer = setTimeout(() => overallAbort.abort(), MODEL_PROBE_TIMEOUT_MS);

    let callsExecuted = 0;

    let textResult: ModelProbeItemResult = { status: 'unknown', durationMs: 0, errorCode: null };
    let streamingResult: ModelProbeStreamingResult = {
      status: 'unknown',
      durationMs: 0,
      errorCode: null,
      deltaCount: 0,
    };
    let toolResult: ModelProbeItemResult = { status: 'unknown', durationMs: 0, errorCode: null };
    let usageResult: ModelProbeUsageResult = {
      status: 'unknown',
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    };
    let cancelResult: ModelProbeCancelResult = {
      status: 'unknown',
      localStopped: false,
      upstreamStopped: false,
      durationMs: 0,
      errorCode: null,
    };

    const baseUsageStart = {
      purpose: 'capability_probe' as const,
      modelId: row.id,
      providerId: row.provider_id,
      actorUserId,
      providerConfigVersion: expectedProviderConfigVersion,
      modelConfigVersion: expectedModelConfigVersion,
      modelDisplayName: row.display_name,
      upstreamModelId: row.upstream_model_id,
      protocol: row.provider_protocol,
      probeId,
      currency: row.currency,
      inputPricePerMillion: row.input_price_per_million,
      outputPricePerMillion: row.output_price_per_million,
      cacheReadPricePerMillion: row.cache_read_price_per_million,
      cacheWritePricePerMillion: row.cache_write_price_per_million,
    };

    const priceSnapshot = {
      inputPricePerMillion: row.input_price_per_million,
      outputPricePerMillion: row.output_price_per_million,
      cacheReadPricePerMillion: row.cache_read_price_per_million,
      cacheWritePricePerMillion: row.cache_write_price_per_million,
    };

    try {
      // 1) Text + Streaming + Usage probe (Call 1 of max 3)
      if (callsExecuted < MODEL_PROBE_MAX_CALLS && this.remainingMs(deadlineMs) > 0) {
        callsExecuted += 1;
        const callStartMs = Date.now();
        const usageId = await this.usageService.recordCallStart({
          ...baseUsageStart,
          attemptNumber: callsExecuted,
        });

        let deltaCount = 0;
        let fullText = '';
        let errorCode: string | null = null;
        let callStatus: 'succeeded' | 'failed' | 'cancelled' | 'unknown' = 'unknown';
        let inputTokens: number | null = null;
        let outputTokens: number | null = null;
        let cacheReadTokens: number | null = null;
        let cacheWriteTokens: number | null = null;
        let usageAvailable = false;

        try {
          const handle = this.piAiClient.stream(
            invocationTarget,
            {
              messages: [{ role: 'user', content: TEXT_STREAMING_PROMPT, timestamp: Date.now() }],
            },
            {
              maxTokens: perCallMaxTokens,
              timeoutMs: Math.max(100, this.remainingMs(deadlineMs)),
              signal: overallAbort.signal,
            },
          );

          for await (const event of handle.stream) {
            if (event.type === 'text_delta') {
              if (event.delta.length > 0) {
                deltaCount += 1;
                fullText += event.delta;
              }
            }
          }

          const finalMsg = await handle.stream.result();
          if (hasReportedUsage(finalMsg.usage)) {
            usageAvailable = true;
            inputTokens = finalMsg.usage.input ?? null;
            outputTokens = finalMsg.usage.output ?? null;
            cacheReadTokens = finalMsg.usage.cacheRead ?? null;
            cacheWriteTokens = finalMsg.usage.cacheWrite ?? null;
            usageResult = {
              status: 'passed',
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheWriteTokens,
            };
          } else {
            usageResult = {
              status: 'unknown',
              inputTokens: null,
              outputTokens: null,
              cacheReadTokens: null,
              cacheWriteTokens: null,
            };
          }

          const durationMs = Math.max(0, Date.now() - callStartMs);
          if (finalMsg.stopReason === 'error') {
            errorCode = sanitizePiAiErrorCode(finalMsg.errorMessage, handle.getLastHttpStatus());
            callStatus = 'failed';
            textResult = { status: 'failed', durationMs, errorCode };
            streamingResult = { status: 'failed', durationMs, errorCode, deltaCount };
          } else if (finalMsg.stopReason === 'aborted') {
            errorCode = overallAbort.signal.aborted ? 'model.probeTimeout' : 'ABORTED';
            callStatus = 'cancelled';
            textResult = { status: 'failed', durationMs, errorCode };
            streamingResult = { status: 'failed', durationMs, errorCode, deltaCount };
          } else {
            const textFromBlocks = finalMsg.content
              .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
              .map((block) => block.text)
              .join('');
            const effectiveText = fullText || textFromBlocks;
            const hasText = effectiveText.trim().length > 0;
            const hasStreaming = hasText && deltaCount > 0;
            callStatus = hasText ? 'succeeded' : 'failed';
            textResult = {
              status: hasText ? 'passed' : 'failed',
              durationMs,
              errorCode: hasText ? null : 'EMPTY_RESPONSE',
            };
            streamingResult = {
              status: hasStreaming ? 'passed' : 'failed',
              durationMs,
              errorCode: hasStreaming ? null : 'NO_STREAM_DELTAS',
              deltaCount,
            };
          }
        } catch (error) {
          const durationMs = Math.max(0, Date.now() - callStartMs);
          errorCode = overallAbort.signal.aborted
            ? 'model.probeTimeout'
            : sanitizePiAiErrorCode(error);
          callStatus = overallAbort.signal.aborted ? 'cancelled' : 'failed';
          textResult = { status: 'failed', durationMs, errorCode };
          streamingResult = { status: 'failed', durationMs, errorCode, deltaCount };
        } finally {
          await this.usageService.recordCallFinish(usageId, {
            status: callStatus,
            usageAvailable,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            ...priceSnapshot,
            durationMs: Math.max(0, Date.now() - callStartMs),
            errorCode,
          });
        }
      }

      // 2) Side-effect-free tool calling probe (Call 2 of max 3)
      if (callsExecuted < MODEL_PROBE_MAX_CALLS && this.remainingMs(deadlineMs) > 0) {
        callsExecuted += 1;
        const callStartMs = Date.now();
        const usageId = await this.usageService.recordCallStart({
          ...baseUsageStart,
          attemptNumber: callsExecuted,
        });

        let errorCode: string | null = null;
        let callStatus: 'succeeded' | 'failed' | 'cancelled' | 'unknown' = 'unknown';
        let inputTokens: number | null = null;
        let outputTokens: number | null = null;
        let cacheReadTokens: number | null = null;
        let cacheWriteTokens: number | null = null;
        let usageAvailable = false;

        try {
          const handle = this.piAiClient.stream(
            invocationTarget,
            {
              messages: [{ role: 'user', content: TOOL_CALL_PROMPT, timestamp: Date.now() }],
              tools: [PROBE_ECHO_TOOL],
            },
            {
              maxTokens: perCallMaxTokens,
              timeoutMs: Math.max(100, this.remainingMs(deadlineMs)),
              signal: overallAbort.signal,
            },
          );

          let validToolCall = false;
          for await (const event of handle.stream) {
            if (event.type === 'toolcall_end') {
              const args = event.toolCall.arguments as Record<string, unknown> | undefined;
              if (
                event.toolCall.name === PROBE_ECHO_TOOL.name &&
                args &&
                typeof args.value === 'string' &&
                args.value.length > 0
              ) {
                validToolCall = true;
              }
            }
          }

          const finalMsg = await handle.stream.result();
          if (hasReportedUsage(finalMsg.usage)) {
            usageAvailable = true;
            inputTokens = finalMsg.usage.input ?? null;
            outputTokens = finalMsg.usage.output ?? null;
            cacheReadTokens = finalMsg.usage.cacheRead ?? null;
            cacheWriteTokens = finalMsg.usage.cacheWrite ?? null;
            if (usageResult.status !== 'passed') {
              usageResult = {
                status: 'passed',
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheWriteTokens,
              };
            }
          }

          if (!validToolCall) {
            for (const block of finalMsg.content) {
              if (
                block.type === 'toolCall' &&
                block.name === PROBE_ECHO_TOOL.name &&
                block.arguments &&
                typeof (block.arguments as Record<string, unknown>).value === 'string'
              ) {
                validToolCall = true;
              }
            }
          }

          const durationMs = Math.max(0, Date.now() - callStartMs);
          if (finalMsg.stopReason === 'error') {
            errorCode = sanitizePiAiErrorCode(finalMsg.errorMessage, handle.getLastHttpStatus());
            callStatus = 'failed';
            toolResult = { status: 'failed', durationMs, errorCode };
          } else if (finalMsg.stopReason === 'aborted') {
            errorCode = overallAbort.signal.aborted ? 'model.probeTimeout' : 'ABORTED';
            callStatus = 'cancelled';
            toolResult = { status: 'failed', durationMs, errorCode };
          } else if (validToolCall) {
            callStatus = 'succeeded';
            toolResult = { status: 'passed', durationMs, errorCode: null };
          } else {
            callStatus = 'succeeded';
            toolResult = { status: 'failed', durationMs, errorCode: 'TOOL_CALL_NOT_EMITTED' };
          }
        } catch (error) {
          const durationMs = Math.max(0, Date.now() - callStartMs);
          errorCode = overallAbort.signal.aborted
            ? 'model.probeTimeout'
            : sanitizePiAiErrorCode(error);
          callStatus = overallAbort.signal.aborted ? 'cancelled' : 'failed';
          toolResult = { status: 'failed', durationMs, errorCode };
        } finally {
          await this.usageService.recordCallFinish(usageId, {
            status: callStatus,
            usageAvailable,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            ...priceSnapshot,
            durationMs: Math.max(0, Date.now() - callStartMs),
            errorCode,
          });
        }
      }

      // 3) Cancel verification probe (Call 3 of max 3)
      if (
        request.includeCancelCheck !== false &&
        callsExecuted < MODEL_PROBE_MAX_CALLS &&
        this.remainingMs(deadlineMs) > 0
      ) {
        callsExecuted += 1;
        const callStartMs = Date.now();
        const usageId = await this.usageService.recordCallStart({
          ...baseUsageStart,
          attemptNumber: callsExecuted,
        });

        const cancelController = new AbortController();
        const onOverallAbort = () => cancelController.abort();
        overallAbort.signal.addEventListener('abort', onOverallAbort, { once: true });
        const cancelTriggerTimer = setTimeout(
          () => cancelController.abort(),
          Math.min(CANCEL_TRIGGER_TIMEOUT_MS, Math.max(100, this.remainingMs(deadlineMs))),
        );

        let localStopped = false;
        let upstreamStopped = false;
        let errorCode: string | null = null;
        let callStatus: 'succeeded' | 'failed' | 'cancelled' | 'unknown' = 'unknown';

        try {
          const handle = this.piAiClient.stream(
            invocationTarget,
            {
              messages: [{ role: 'user', content: CANCEL_PROBE_PROMPT, timestamp: Date.now() }],
            },
            {
              maxTokens: perCallMaxTokens,
              timeoutMs: Math.max(100, this.remainingMs(deadlineMs)),
              signal: cancelController.signal,
            },
          );

          for await (const event of handle.stream) {
            if (event.type === 'start' || event.type === 'text_start' || event.type === 'text_delta') {
              cancelController.abort();
              break;
            }
          }
          cancelController.abort();
          localStopped = true;
          upstreamStopped = await handle.waitForUpstreamClose(UPSTREAM_CLOSE_WAIT_MS);
          callStatus = 'cancelled';
          const status: ModelProbeStatus = localStopped && upstreamStopped ? 'passed' : 'unknown';
          cancelResult = {
            status,
            localStopped,
            upstreamStopped,
            durationMs: Math.max(0, Date.now() - callStartMs),
            errorCode: upstreamStopped ? null : 'UPSTREAM_CLOSE_UNCONFIRMED',
          };
        } catch (error) {
          localStopped = cancelController.signal.aborted;
          errorCode = sanitizePiAiErrorCode(error);
          callStatus = localStopped ? 'cancelled' : 'failed';
          cancelResult = {
            status: localStopped ? 'unknown' : 'failed',
            localStopped,
            upstreamStopped,
            durationMs: Math.max(0, Date.now() - callStartMs),
            errorCode,
          };
        } finally {
          clearTimeout(cancelTriggerTimer);
          overallAbort.signal.removeEventListener('abort', onOverallAbort);
          await this.usageService.recordCallFinish(usageId, {
            status: callStatus,
            usageAvailable: false,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            ...priceSnapshot,
            durationMs: Math.max(0, Date.now() - callStartMs),
            errorCode,
          });
        }
      }
    } finally {
      clearTimeout(overallTimer);
    }

    const totalDurationMs = Math.max(0, Date.now() - probeStartMs);
    const nextTextReady = textResult.status === 'passed';
    const nextStreamingReady = streamingResult.status === 'passed';

    // Conditional commit: stale probe results MUST NOT overwrite or enable a modified config.
    const commitOutcome = await this.db.runInTransaction(async (manager) => {
      const currentRows = await this.db.query<{
        provider_config_version: number;
        model_config_version: number;
        provider_status: ModelProviderStatus;
        model_status: ModelStatus;
        text_ready: boolean;
        streaming_ready: boolean;
      }>(
        `SELECT
           p.config_version AS provider_config_version,
           m.config_version AS model_config_version,
           p.status AS provider_status,
           m.status AS model_status,
           m.text_ready,
           m.streaming_ready
         FROM abi_model m
         INNER JOIN abi_model_provider p ON p.id = m.provider_id
         WHERE m.id = $1
         FOR UPDATE OF m, p`,
        [modelId],
        manager,
      );

      const current = currentRows[0];
      const stale =
        !current ||
        current.provider_config_version !== expectedProviderConfigVersion ||
        current.model_config_version !== expectedModelConfigVersion ||
        current.provider_status === 'archived' ||
        current.model_status === 'archived';

      if (stale) {
        return {
          evidenceApplied: false,
          staleConfigChanged: true,
          chatReady: false,
        };
      }

      await this.db.query(
        `UPDATE abi_model
         SET text_ready = $2,
             streaming_ready = $3,
             tool_calling_status = $4,
             usage_status = $5,
             cancel_status = $6,
             probed_at = $7,
             probed_config_version = $8,
             updated_by = $9,
             updated_at = now()
         WHERE id = $1`,
        [
          modelId,
          nextTextReady,
          nextStreamingReady,
          toolResult.status,
          usageResult.status,
          cancelResult.status,
          probeStartedAt.toISOString(),
          expectedModelConfigVersion,
          actorUserId,
        ],
        manager,
      );

      const chatReady = isModelChatReady({
        providerStatus: current.provider_status,
        modelStatus: current.model_status,
        textReady: nextTextReady,
        streamingReady: nextStreamingReady,
      });

      return {
        evidenceApplied: true,
        staleConfigChanged: false,
        chatReady,
      };
    });

    await this.auditWrite.recordOperationBestEffort({
      actorUserId,
      action: 'model.capability_probed',
      resourceKind: 'model',
      resourceId: modelId,
      outcome:
        commitOutcome.evidenceApplied && nextTextReady && nextStreamingReady ? 'allowed' : 'failed',
      traceId: currentTraceId(),
      ...(meta ? { httpMethod: meta.httpMethod, httpPath: meta.httpPath, ipAddress: meta.ipAddress, userAgent: meta.userAgent } : {}),
      detail: {
        probeId,
        providerId: row.provider_id,
        protocol: row.provider_protocol,
        providerConfigVersion: expectedProviderConfigVersion,
        modelConfigVersion: expectedModelConfigVersion,
        callsExecuted,
        totalDurationMs,
        textStatus: textResult.status,
        streamingStatus: streamingResult.status,
        toolCallingStatus: toolResult.status,
        usageStatus: usageResult.status,
        cancelStatus: cancelResult.status,
        localStopped: cancelResult.localStopped,
        upstreamStopped: cancelResult.upstreamStopped,
        evidenceApplied: commitOutcome.evidenceApplied,
        staleConfigChanged: commitOutcome.staleConfigChanged,
        chatReady: commitOutcome.chatReady,
        textErrorCode: textResult.errorCode,
        streamingErrorCode: streamingResult.errorCode,
        toolErrorCode: toolResult.errorCode,
        cancelErrorCode: cancelResult.errorCode,
      },
    });

    return {
      probeId,
      modelId: row.id,
      providerId: row.provider_id,
      providerConfigVersion: expectedProviderConfigVersion,
      modelConfigVersion: expectedModelConfigVersion,
      probedAt: probeStartedAt.toISOString(),
      totalDurationMs,
      callsExecuted,
      text: textResult,
      streaming: streamingResult,
      toolCalling: toolResult,
      usage: usageResult,
      cancel: cancelResult,
      evidenceApplied: commitOutcome.evidenceApplied,
      staleConfigChanged: commitOutcome.staleConfigChanged,
      chatReady: commitOutcome.chatReady,
    };
  }
}
