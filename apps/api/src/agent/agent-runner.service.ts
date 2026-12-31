import {
  TASK_MAX_MODEL_CALLS,
  TASK_MAX_MODEL_RETRIES,
  TASK_MAX_OUTPUT_TOKENS,
  TASK_MODEL_REQUEST_TIMEOUT_MS,
  TASK_TIMEOUT_MS,
  TASK_UPSTREAM_IDLE_TIMEOUT_MS,
  type ModelCurrency,
  type ModelProviderAuthMode,
  type ModelProviderProtocol,
  type TaskStatus,
  type TaskTerminationCategory,
  type TaskUsageSummary,
} from '@abi/shared';
import {
  runAgentLoop,
  type AgentContext,
  type AgentEvent,
  type AgentMessage,
  type StreamFn,
} from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';
import { Inject, Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import {
  SecurityInvalidationService,
  type SecurityInvalidationEvent,
} from '../core/runtime/security-invalidation.service.js';
import { AuthorizationService } from '../identity/authorization.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ModelSecretService } from '../models/model-secret.service.js';
import {
  ModelUsageService,
  addExactDecimalCosts,
  calculateEstimatedModelCost,
} from '../models/model-usage.service.js';
import {
  classifyModelRetry,
  computeRetryDelayMs,
} from '../models/model-retry-policy.js';
import {
  PiAiClientService,
  hasReportedUsage,
  sanitizePiAiErrorCode,
} from '../models/pi-ai-client.service.js';
import {
  PLAIN_CHAT_SYSTEM_PROMPT,
  checkPlainChatContextWindow,
  extractSafeAssistantText,
} from './agent-prompt.js';
import {
  TaskAdmissionService,
  type TaskAborter,
  type TaskDispatcher,
} from './task-admission.service.js';

interface TaskSnapshotRow {
  id: string;
  conversation_id: string;
  owner_user_id: string;
  client_request_id: string;
  status: TaskStatus;
  execution_id: string | null;
  input_snapshot: {
    content: string;
    action?: string;
    explicitSkillId?: string | null;
  };
  config_snapshot: {
    modelId: string;
    providerId: string;
    providerName: string;
    protocol: ModelProviderProtocol;
    upstreamModelId: string;
    displayName: string;
    providerConfigVersion: number;
    modelConfigVersion: number;
    contextWindowTokens: number;
    maxOutputTokens: number;
    currency: ModelCurrency;
    inputPricePerMillion: string | null;
    outputPricePerMillion: string | null;
    cacheReadPricePerMillion: string | null;
    cacheWritePricePerMillion: string | null;
    budgets?: {
      maxModelCalls?: number;
      maxModelRetries?: number;
      maxToolCalls?: number;
      maxInputBytes?: number;
      maxOutputTokens?: number;
      timeoutMs?: number;
      modelRequestTimeoutMs?: number;
      upstreamIdleTimeoutMs?: number;
      cancelGraceMs?: number;
    };
  };
  model_calls_used: number;
  next_event_seq: number;
  started_at: Date | string | null;
}

interface LiveProviderModelRow {
  provider_status: string;
  provider_config_version: number;
  base_url: string;
  auth_mode: ModelProviderAuthMode;
  allow_private_http: boolean;
  protocol: ModelProviderProtocol;
  model_status: string;
  model_config_version: number;
  has_grant: boolean;
}

interface GuardedRunError {
  readonly code: string;
  readonly messageKey: string;
  readonly terminationCategory: TaskTerminationCategory;
  readonly nextStatus: 'failed' | 'cancelled';
}

const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
} as const;

const SHUTDOWN_DRAIN_MS = 5_000;
const SECURITY_REVALIDATE_INTERVAL_MS = 1_000;

interface ActiveTaskEntry {
  readonly task: TaskSnapshotRow;
  readonly executionId: string;
  readonly controller: AbortController;
  securityFailure: GuardedRunError | null;
  revalidating: boolean;
  settled: boolean;
  revalidateTimer?: NodeJS.Timeout;
}

function extractRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return result as T[];
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function mapErrorCodeToMessageKey(errorCode: string, category: TaskTerminationCategory): string {
  if (category === 'security') {
    if (errorCode === 'PROVIDER_CONFIG_CHANGED' || errorCode === 'MODEL_CONFIG_CHANGED') {
      return 'task.configChanged';
    }
    if (errorCode === 'MODEL_ACCESS_REVOKED') {
      return 'task.modelAccessRevoked';
    }
    if (errorCode === 'USER_ACCESS_REVOKED') {
      return 'task.userAccessRevoked';
    }
    return 'task.securityTerminated';
  }
  switch (errorCode) {
    case 'CONTEXT_WINDOW_EXCEEDED':
      return 'task.contextWindowExceeded';
    case 'MODEL_CALL_BUDGET_EXCEEDED':
      return 'task.budgetExceeded';
    case 'TASK_TIMEOUT':
      return 'task.timeout';
    case 'REQUEST_TIMEOUT':
      return 'task.requestTimeout';
    case 'UPSTREAM_IDLE_TIMEOUT':
      return 'task.idleTimeout';
    case 'ABORTED':
      return 'task.cancelled';
    case 'HTTP_401':
    case 'HTTP_403':
      return 'task.upstreamAuthFailed';
    case 'HTTP_429':
      return 'task.upstreamRateLimited';
    default:
      return 'task.executionFailed';
  }
}

@Injectable()
export class AgentRunnerService
  implements TaskDispatcher, TaskAborter, OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AgentRunnerService.name);
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly activeEntries = new Map<string, ActiveTaskEntry>();
  private readonly activeExecutions = new Map<string, Promise<void>>();
  private unsubscribeInvalidation?: () => void;
  private securityRevalidateIntervalMs = SECURITY_REVALIDATE_INTERVAL_MS;
  private retryRng?: () => number;
  private shuttingDown = false;

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(TaskAdmissionService) private readonly taskAdmission: TaskAdmissionService,
    @Inject(AuthorizationService) private readonly authorization: AuthorizationService,
    @Inject(ModelSecretService) private readonly secrets: ModelSecretService,
    @Inject(ModelUsageService) private readonly usageService: ModelUsageService,
    @Inject(PiAiClientService) private readonly piAi: PiAiClientService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Optional()
    @Inject(SecurityInvalidationService)
    private readonly invalidation?: SecurityInvalidationService,
    @Optional()
    @Inject(AuditWriteService)
    private readonly audit?: AuditWriteService,
  ) {}

  onModuleInit(): void {
    this.taskAdmission.setDispatcherIfUnset(this);
    this.taskAdmission.setAborterIfUnset(this);
    this.unsubscribeInvalidation = this.invalidation?.subscribe((event) => {
      this.handleSecurityInvalidation(event);
    });
  }

  setSecurityRevalidateIntervalMsForTesting(ms: number): void {
    this.securityRevalidateIntervalMs = Math.max(20, ms);
  }

  setRetryRngForTesting(rng: (() => number) | undefined): void {
    this.retryRng = rng;
  }

  private handleSecurityInvalidation(event: SecurityInvalidationEvent): void {
    for (const entry of this.activeEntries.values()) {
      if (this.eventAffectsTask(event, entry.task)) {
        void this.revalidateActiveTask(entry);
      }
    }
  }

  private eventAffectsTask(event: SecurityInvalidationEvent, task: TaskSnapshotRow): boolean {
    switch (event.type) {
      case 'user_disabled':
      case 'user_roles_changed':
        return task.owner_user_id === event.userId;
      case 'role_members_changed':
        return event.userIds.includes(task.owner_user_id);
      case 'role_permissions_changed':
      case 'role_deleted':
        return true;
      case 'model_grant_revoked':
      case 'model_changed':
        return task.config_snapshot.modelId === event.modelId;
      case 'provider_changed':
        return task.config_snapshot.providerId === event.providerId;
    }
  }

  private async revalidateActiveTask(entry: ActiveTaskEntry): Promise<void> {
    if (entry.settled || entry.revalidating || entry.securityFailure) {
      return;
    }
    entry.revalidating = true;
    try {
      const check = await this.verifyLiveEligibilityAndConfig(entry.task, entry.executionId);
      if (entry.settled) {
        return;
      }
      if (!check.ok && check.failure.terminationCategory === 'security') {
        entry.securityFailure = check.failure;
        entry.controller.abort(new Error(check.failure.code));
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'unknown';
      this.logger.warn(`Security revalidation check failed for ${entry.task.id}: ${msg}`);
    } finally {
      entry.revalidating = false;
    }
  }

  /**
   * Fires asynchronous execution of a committed task.
   * Returns immediately so HTTP admission stays non-blocking.
   */
  dispatch(taskId: string): void {
    if (this.shuttingDown) {
      return;
    }
    const execution: Promise<void> = this.runTask(taskId)
      .then(() => undefined)
      .catch((error) => {
        const msg = error instanceof Error ? error.message : 'Unknown execution error';
        this.logger.error(`Unhandled agent task failure for ${taskId}: ${msg}`);
      });
    this.activeExecutions.set(taskId, execution);
    void execution.finally(() => {
      this.activeExecutions.delete(taskId);
    });
  }

  /**
   * Requests cooperative cancellation of an in-flight task execution on this process.
   */
  abortTask(taskId: string): boolean {
    const controller = this.activeAbortControllers.get(taskId);
    if (!controller) return false;
    controller.abort(new Error('ABORTED'));
    return true;
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    this.unsubscribeInvalidation?.();
    this.unsubscribeInvalidation = undefined;
    for (const entry of this.activeEntries.values()) {
      entry.settled = true;
      if (entry.revalidateTimer) {
        clearInterval(entry.revalidateTimer);
        entry.revalidateTimer = undefined;
      }
    }
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort(new Error('ABORTED'));
    }
    if (this.activeExecutions.size === 0) return;

    const drain = Promise.allSettled([...this.activeExecutions.values()]);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      drain,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_DRAIN_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /**
   * Claims and executes a single plain-chat task through `@earendil-works/pi-agent-core`.
   * Only tasks that transition `accepted -> running` with a fresh executionId enter Pi Agent.
   */
  async runTask(
    taskId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<TaskStatus | null> {
    const executionId = randomUUID();
    const claimed = await this.taskAdmission.claimTask(taskId, executionId);
    if (!claimed) {
      return null;
    }

    const taskAbort = new AbortController();
    this.activeAbortControllers.set(taskId, taskAbort);
    const onExternalAbort = () => taskAbort.abort(options?.signal?.reason ?? new Error('ABORTED'));
    if (options?.signal) {
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const startedMs = this.clock.now().getTime();
    let assistantMessageId: string | null = null;
    let modelCallsUsed = 0;
    let accumulatedText = '';
    let lastUsageAvailable = false;
    let totalInputTokens: number | null = null;
    let totalOutputTokens: number | null = null;
    let totalCacheReadTokens: number | null = null;
    let totalCacheWriteTokens: number | null = null;
    const callEstimatedCosts: Array<string | null> = [];
    let currency: ModelCurrency | null = null;
    let guardedFailure: GuardedRunError | null = null;
    let taskTimeoutHit = false;
    let activeEntry: ActiveTaskEntry | null = null;
    let taskTimeoutTimer: NodeJS.Timeout | undefined;

    try {
      const taskRows = (await this.db.query(
        `SELECT
           id,
           conversation_id,
           owner_user_id,
           client_request_id,
           status,
           execution_id,
           input_snapshot,
           config_snapshot,
           model_calls_used,
           next_event_seq,
           started_at
         FROM abi_agent_task
         WHERE id = $1 AND execution_id = $2
         LIMIT 1`,
        [taskId, executionId],
      )) as TaskSnapshotRow[];

      const task = taskRows[0];
      if (!task) {
        return null;
      }

      const cfg = task.config_snapshot;
      currency = cfg.currency;

      activeEntry = {
        task,
        executionId,
        controller: taskAbort,
        securityFailure: null,
        revalidating: false,
        settled: false,
      };
      activeEntry.revalidateTimer = setInterval(() => {
        if (activeEntry) {
          void this.revalidateActiveTask(activeEntry);
        }
      }, this.securityRevalidateIntervalMs);
      activeEntry.revalidateTimer.unref?.();
      this.activeEntries.set(taskId, activeEntry);

      const maxModelCalls = Math.min(
        Math.max(1, cfg.budgets?.maxModelCalls ?? TASK_MAX_MODEL_CALLS),
        20,
      );
      const maxModelRetries = Math.min(
        Math.max(0, cfg.budgets?.maxModelRetries ?? TASK_MAX_MODEL_RETRIES),
        5,
      );
      const maxOutputTokens = Math.min(
        cfg.maxOutputTokens,
        cfg.budgets?.maxOutputTokens ?? TASK_MAX_OUTPUT_TOKENS,
        32_768,
      );
      const taskTimeoutMs = Math.min(
        Math.max(1_000, cfg.budgets?.timeoutMs ?? TASK_TIMEOUT_MS),
        600_000,
      );
      const modelRequestTimeoutMs = Math.min(
        taskTimeoutMs,
        Math.max(1_000, cfg.budgets?.modelRequestTimeoutMs ?? TASK_MODEL_REQUEST_TIMEOUT_MS),
        300_000,
      );
      const upstreamIdleTimeoutMs = Math.min(
        modelRequestTimeoutMs,
        Math.max(1_000, cfg.budgets?.upstreamIdleTimeoutMs ?? TASK_UPSTREAM_IDLE_TIMEOUT_MS),
        120_000,
      );

      taskTimeoutTimer = setTimeout(() => {
        taskTimeoutHit = true;
        taskAbort.abort(new Error('TASK_TIMEOUT'));
      }, taskTimeoutMs);
      taskTimeoutTimer.unref?.();

      // Create placeholder assistant message and record task.started + message.started events.
      const nowIso = this.clock.now().toISOString();
      assistantMessageId = await this.db.runInTransaction(async (manager) => {
        const msgRows = (await manager.query(
          `INSERT INTO abi_agent_message (
             conversation_id, task_id, owner_user_id, role, status, content, covered_event_seq, created_at, updated_at
           )
           VALUES ($1, $2, $3, 'assistant', 'streaming', '', 0, $4, $4)
           RETURNING id`,
          [task.conversation_id, task.id, task.owner_user_id, nowIso],
        )) as Array<{ id: string }>;

        const msgId = msgRows[0]!.id;

        const seqRows = extractRows<{ next_event_seq: number }>(
          await manager.query(
            `UPDATE abi_agent_task
             SET assistant_message_id = $2,
                 next_event_seq = next_event_seq + 2,
                 updated_at = $3
             WHERE id = $1
             RETURNING next_event_seq`,
            [task.id, msgId, nowIso],
          ),
        );

        const nextSeq = Number(seqRows[0]?.next_event_seq ?? 4);
        const startedSeq = nextSeq - 2;
        const msgStartedSeq = nextSeq - 1;

        await manager.query(
          `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
           VALUES
             ($1, $2, $3, 'task.started', $4::jsonb, $7),
             ($1, $2, $5, 'message.started', $6::jsonb, $7)`,
          [
            task.conversation_id,
            task.id,
            startedSeq,
            JSON.stringify({
              taskId: task.id,
              conversationId: task.conversation_id,
              modelId: cfg.modelId,
              providerId: cfg.providerId,
              startedAt: nowIso,
            }),
            msgStartedSeq,
            JSON.stringify({
              taskId: task.id,
              messageId: msgId,
              role: 'assistant',
            }),
            nowIso,
          ],
        );

        return msgId;
      });

      // Pre-flight context window enforcement (no truncation of system prompt or current input).
      const windowCheck = checkPlainChatContextWindow({
        systemPrompt: PLAIN_CHAT_SYSTEM_PROMPT,
        userContent: task.input_snapshot.content,
        contextWindowTokens: cfg.contextWindowTokens,
        maxOutputTokens,
      });
      if (!windowCheck.fits) {
        guardedFailure = {
          code: 'CONTEXT_WINDOW_EXCEEDED',
          messageKey: 'task.contextWindowExceeded',
          terminationCategory: 'error',
          nextStatus: 'failed',
        };
        return await this.finalizeTask({
          taskId: task.id,
          conversationId: task.conversation_id,
          executionId,
          assistantMessageId,
          nextStatus: 'failed',
          terminationCategory: 'error',
          reasonCode: guardedFailure.code,
          errorCode: guardedFailure.code,
          errorMessageKey: guardedFailure.messageKey,
          assistantContent: '',
          assistantStatus: 'failed',
          modelCallsUsed,
          durationMs: this.clock.now().getTime() - startedMs,
          usageSummary: {
            usageAvailable: false,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            currency,
            estimatedCost: null,
          },
        });
      }

      const piApi =
        cfg.protocol === 'anthropic_messages' ? 'anthropic-messages' : 'openai-completions';
      const piModel: Model<any> = {
        id: cfg.upstreamModelId,
        name: cfg.displayName,
        api: piApi,
        provider: cfg.providerId,
        baseUrl: '',
        input: ['text'],
        reasoning: false,
        cost: ZERO_COST,
        contextWindow: cfg.contextWindowTokens,
        maxTokens: maxOutputTokens,
      };

      const streamFn: StreamFn = async (
        model: Model<any>,
        context: TranscriptContext,
        callOptions,
      ) => {
        const out = createAssistantMessageEventStream();

        const abortableSleep = (ms: number): Promise<boolean> => {
          if (ms <= 0) return Promise.resolve(!taskAbort.signal.aborted && !callOptions?.signal?.aborted);
          if (taskAbort.signal.aborted || callOptions?.signal?.aborted) {
            return Promise.resolve(false);
          }
          return new Promise<boolean>((resolve) => {
            const onAbort = () => {
              clearTimeout(timer);
              resolve(false);
            };
            const timer = setTimeout(() => {
              taskAbort.signal.removeEventListener('abort', onAbort);
              callOptions?.signal?.removeEventListener('abort', onAbort);
              resolve(true);
            }, ms);
            timer.unref?.();
            taskAbort.signal.addEventListener('abort', onAbort, { once: true });
            callOptions?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        };

        void (async () => {
          let finalMessage: AssistantMessage | null = null;
          let emittedAnyOutput = false;

          for (let stepAttempt = 0; stepAttempt <= maxModelRetries; stepAttempt += 1) {
            // 1. Check security termination, cancellation, or task timeout before touching DB or outbound.
            if (activeEntry?.securityFailure) {
              guardedFailure = activeEntry.securityFailure;
              const errMsg: AssistantMessage = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: emptyUsage(),
                stopReason: 'aborted',
                errorMessage: activeEntry.securityFailure.code,
                timestamp: Date.now(),
              };
              finalMessage = errMsg;
              out.push({ type: 'error', reason: 'aborted', error: errMsg });
              break;
            }
            if (taskAbort.signal.aborted || callOptions?.signal?.aborted) {
              const code = taskTimeoutHit ? 'TASK_TIMEOUT' : 'ABORTED';
              guardedFailure ??= {
                code,
                messageKey: mapErrorCodeToMessageKey(code, taskTimeoutHit ? 'error' : 'user_cancel'),
                terminationCategory: taskTimeoutHit ? 'error' : 'user_cancel',
                nextStatus: taskTimeoutHit ? 'failed' : 'cancelled',
              };
              const errMsg: AssistantMessage = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: emptyUsage(),
                stopReason: taskTimeoutHit ? 'error' : 'aborted',
                errorMessage: code,
                timestamp: Date.now(),
              };
              finalMessage = errMsg;
              out.push({
                type: 'error',
                reason: taskTimeoutHit ? 'error' : 'aborted',
                error: errMsg,
              });
              break;
            }

            // 2. Re-verify identity, permissions, active status, model grant & frozen config version.
            const liveCheck = await this.verifyLiveEligibilityAndConfig(task, executionId);
            if (!liveCheck.ok) {
              guardedFailure = liveCheck.failure;
              const errMsg: AssistantMessage = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: emptyUsage(),
                stopReason: 'aborted',
                errorMessage: liveCheck.failure.code,
                timestamp: Date.now(),
              };
              finalMessage = errMsg;
              out.push({ type: 'error', reason: 'aborted', error: errMsg });
              break;
            }

            // 3. Atomically reserve one model call budget slot before issuing outbound request.
            const reservedAttempt = await this.reserveModelCallBudget(
              task.id,
              executionId,
              maxModelCalls,
            );
            if (reservedAttempt === null) {
              guardedFailure = {
                code: 'MODEL_CALL_BUDGET_EXCEEDED',
                messageKey: 'task.budgetExceeded',
                terminationCategory: 'error',
                nextStatus: 'failed',
              };
              await this.audit?.recordOperationBestEffort({
                occurredAt: this.clock.now(),
                actorUserId: task.owner_user_id,
                actorUsername: null,
                action: 'task.budget_denied',
                resourceKind: 'task',
                resourceId: task.id,
                outcome: 'denied',
                detail: {
                  conversationId: task.conversation_id,
                  taskId: task.id,
                  reasonCode: 'MODEL_CALL_BUDGET_EXCEEDED',
                  maxModelCalls,
                },
              });
              const errMsg: AssistantMessage = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: emptyUsage(),
                stopReason: 'error',
                errorMessage: 'MODEL_CALL_BUDGET_EXCEEDED',
                timestamp: Date.now(),
              };
              finalMessage = errMsg;
              out.push({ type: 'error', reason: 'error', error: errMsg });
              break;
            }
            modelCallsUsed = reservedAttempt;

            // 4. Load decrypted credentials from the frozen provider (never logged or returned).
            let apiKey: string | undefined;
            let extraHeaders: Record<string, string> | undefined;
            try {
              if (liveCheck.authMode === 'api_key') {
                apiKey =
                  (await this.secrets.loadDecryptedSecret(cfg.providerId, 'api_key')) ?? undefined;
              }
              extraHeaders = await this.secrets.loadDecryptedExtraHeaders(cfg.providerId);
            } catch {
              guardedFailure = {
                code: 'CREDENTIAL_UNAVAILABLE',
                messageKey: 'task.executionFailed',
                terminationCategory: 'security',
                nextStatus: 'failed',
              };
              const errMsg: AssistantMessage = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: emptyUsage(),
                stopReason: 'error',
                errorMessage: 'CREDENTIAL_UNAVAILABLE',
                timestamp: Date.now(),
              };
              finalMessage = errMsg;
              out.push({ type: 'error', reason: 'error', error: errMsg });
              break;
            }

            // 5. Register `chat` usage row BEFORE outbound call.
            const callStartedMs = this.clock.now().getTime();
            const usageId = await this.usageService.recordCallStart({
              purpose: 'chat',
              modelId: cfg.modelId,
              providerId: cfg.providerId,
              actorUserId: task.owner_user_id,
              providerConfigVersion: cfg.providerConfigVersion,
              modelConfigVersion: cfg.modelConfigVersion,
              modelDisplayName: cfg.displayName,
              upstreamModelId: cfg.upstreamModelId,
              protocol: cfg.protocol,
              taskId: task.id,
              attemptNumber: reservedAttempt,
              currency: cfg.currency,
              inputPricePerMillion: cfg.inputPricePerMillion,
              outputPricePerMillion: cfg.outputPricePerMillion,
              cacheReadPricePerMillion: cfg.cacheReadPricePerMillion,
              cacheWritePricePerMillion: cfg.cacheWritePricePerMillion,
            });

            // 6. Enforce per-request timeout (capped by remaining task time) and upstream idle timeout.
            const remainingTaskMs = Math.max(
              100,
              taskTimeoutMs - (this.clock.now().getTime() - startedMs),
            );
            const requestTimeoutMs = Math.min(remainingTaskMs, modelRequestTimeoutMs);

            const reqAbort = new AbortController();
            let reqTimeoutHit = false;
            let idleTimeoutHit = false;
            let idleTimer: NodeJS.Timeout | undefined;

            const resetIdleTimer = () => {
              if (idleTimer) clearTimeout(idleTimer);
              idleTimer = setTimeout(() => {
                idleTimeoutHit = true;
                reqAbort.abort(new Error('UPSTREAM_IDLE_TIMEOUT'));
              }, upstreamIdleTimeoutMs);
              idleTimer.unref?.();
            };

            const reqTimeoutTimer = setTimeout(() => {
              reqTimeoutHit = true;
              reqAbort.abort(new Error('REQUEST_TIMEOUT'));
            }, requestTimeoutMs);
            reqTimeoutTimer.unref?.();

            const forwardTaskAbort = () =>
              reqAbort.abort(taskAbort.signal.reason ?? new Error('ABORTED'));
            const forwardCallAbort = () =>
              reqAbort.abort(callOptions?.signal?.reason ?? new Error('ABORTED'));
            taskAbort.signal.addEventListener('abort', forwardTaskAbort, { once: true });
            callOptions?.signal?.addEventListener('abort', forwardCallAbort, { once: true });

            resetIdleTimer();

            const handle = this.piAi.stream(
              {
                providerId: cfg.providerId,
                modelId: cfg.modelId,
                protocol: cfg.protocol,
                baseUrl: liveCheck.baseUrl,
                authMode: liveCheck.authMode,
                ...(apiKey ? { apiKey } : {}),
                ...(extraHeaders && Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
                allowPrivateHttp: liveCheck.allowPrivateHttp,
                upstreamModelId: cfg.upstreamModelId,
                displayName: cfg.displayName,
                contextWindowTokens: cfg.contextWindowTokens,
                maxOutputTokens,
              },
              context,
              {
                maxTokens: maxOutputTokens,
                timeoutMs: requestTimeoutMs,
                signal: reqAbort.signal,
              },
            );

            let attemptFinalMessage: AssistantMessage | null = null;
            let attemptErrorCode: string | null = null;
            let attemptErrorReason: 'error' | 'aborted' = 'error';
            let attemptSawError = false;
            let bufferedErrorEvent: AssistantMessageEvent | null = null;
            const bufferedNonErrorEvents: AssistantMessageEvent[] = [];

            try {
              for await (const event of handle.stream) {
                resetIdleTimer();
                if (activeEntry?.securityFailure) {
                  guardedFailure = activeEntry.securityFailure;
                  accumulatedText = '';
                  attemptSawError = true;
                  attemptErrorReason = 'aborted';
                  attemptErrorCode = activeEntry.securityFailure.code;
                  bufferedErrorEvent = {
                    type: 'error',
                    reason: 'aborted',
                    error: {
                      role: 'assistant',
                      content: [],
                      api: model.api,
                      provider: model.provider,
                      model: model.id,
                      usage: emptyUsage(),
                      stopReason: 'aborted',
                      errorMessage: attemptErrorCode,
                      timestamp: Date.now(),
                    },
                  } as AssistantMessageEvent;
                  break;
                }
                // Strip internal reasoning events so thinking never reaches storage or callers.
                if (
                  event.type === 'thinking_start' ||
                  event.type === 'thinking_delta' ||
                  event.type === 'thinking_end'
                ) {
                  continue;
                }
                if (
                  event.type === 'text_delta' ||
                  event.type === 'toolcall_start' ||
                  event.type === 'toolcall_delta' ||
                  event.type === 'toolcall_end'
                ) {
                  emittedAnyOutput = true;
                  if (event.type === 'text_delta') {
                    accumulatedText += event.delta;
                  }
                  for (const pending of bufferedNonErrorEvents.splice(0, bufferedNonErrorEvents.length)) {
                    out.push(pending);
                  }
                  out.push(event);
                  continue;
                }
                if (event.type === 'done') {
                  attemptFinalMessage = sanitizeAssistantMessage(event.message);
                  for (const pending of bufferedNonErrorEvents.splice(0, bufferedNonErrorEvents.length)) {
                    out.push(pending);
                  }
                  out.push({ ...event, message: attemptFinalMessage });
                } else if (event.type === 'error') {
                  attemptSawError = true;
                  attemptErrorReason = event.reason;
                  attemptFinalMessage = sanitizeAssistantMessage(event.error);
                  attemptErrorCode = idleTimeoutHit
                    ? 'UPSTREAM_IDLE_TIMEOUT'
                    : reqTimeoutHit
                      ? taskTimeoutHit
                        ? 'TASK_TIMEOUT'
                        : 'REQUEST_TIMEOUT'
                      : taskAbort.signal.aborted
                        ? taskTimeoutHit
                          ? 'TASK_TIMEOUT'
                          : 'ABORTED'
                        : (() => {
                            const sanitized = sanitizePiAiErrorCode(
                              event.error.errorMessage,
                              handle.getLastHttpStatus(),
                            );
                            return sanitized === 'ABORTED' ? 'UPSTREAM_ERROR' : sanitized;
                          })();
                  bufferedErrorEvent = {
                    type: 'error',
                    reason: event.reason,
                    error: { ...attemptFinalMessage, errorMessage: attemptErrorCode },
                  } as AssistantMessageEvent;
                } else {
                  if (emittedAnyOutput) {
                    out.push(event);
                  } else {
                    bufferedNonErrorEvents.push(event);
                  }
                }
              }
            } catch (error) {
              attemptSawError = true;
              attemptErrorCode = idleTimeoutHit
                ? 'UPSTREAM_IDLE_TIMEOUT'
                : reqTimeoutHit
                  ? taskTimeoutHit
                    ? 'TASK_TIMEOUT'
                    : 'REQUEST_TIMEOUT'
                  : taskAbort.signal.aborted
                    ? taskTimeoutHit
                      ? 'TASK_TIMEOUT'
                      : 'ABORTED'
                    : sanitizePiAiErrorCode(error, handle.getLastHttpStatus());
              attemptErrorReason =
                taskAbort.signal.aborted && !taskTimeoutHit ? 'aborted' : 'error';
              const errMsg: AssistantMessage = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: emptyUsage(),
                stopReason: attemptErrorReason,
                errorMessage: attemptErrorCode,
                timestamp: Date.now(),
              };
              attemptFinalMessage = errMsg;
              bufferedErrorEvent = {
                type: 'error',
                reason: attemptErrorReason,
                error: errMsg,
              } as AssistantMessageEvent;
            } finally {
              if (idleTimer) clearTimeout(idleTimer);
              clearTimeout(reqTimeoutTimer);
              taskAbort.signal.removeEventListener('abort', forwardTaskAbort);
              callOptions?.signal?.removeEventListener('abort', forwardCallAbort);

              const callDurationMs = this.clock.now().getTime() - callStartedMs;
              const reported = hasReportedUsage(attemptFinalMessage?.usage);
              const usageInput = reported ? (attemptFinalMessage?.usage.input ?? null) : null;
              const usageOutput = reported ? (attemptFinalMessage?.usage.output ?? null) : null;
              const usageCacheRead = reported ? (attemptFinalMessage?.usage.cacheRead ?? null) : null;
              const usageCacheWrite = reported ? (attemptFinalMessage?.usage.cacheWrite ?? null) : null;

              if (reported) {
                lastUsageAvailable = true;
                totalInputTokens = (totalInputTokens ?? 0) + (usageInput ?? 0);
                totalOutputTokens = (totalOutputTokens ?? 0) + (usageOutput ?? 0);
                totalCacheReadTokens = (totalCacheReadTokens ?? 0) + (usageCacheRead ?? 0);
                totalCacheWriteTokens = (totalCacheWriteTokens ?? 0) + (usageCacheWrite ?? 0);
              }

              const callCost = calculateEstimatedModelCost({
                usageAvailable: reported,
                inputTokens: usageInput,
                outputTokens: usageOutput,
                cacheReadTokens: usageCacheRead,
                cacheWriteTokens: usageCacheWrite,
                inputPricePerMillion: cfg.inputPricePerMillion,
                outputPricePerMillion: cfg.outputPricePerMillion,
                cacheReadPricePerMillion: cfg.cacheReadPricePerMillion,
                cacheWritePricePerMillion: cfg.cacheWritePricePerMillion,
              });
              callEstimatedCosts.push(callCost);

              const usageStatus =
                !attemptSawError &&
                attemptFinalMessage &&
                attemptFinalMessage.stopReason !== 'error' &&
                attemptFinalMessage.stopReason !== 'aborted'
                  ? 'succeeded'
                  : attemptErrorCode === 'ABORTED'
                    ? 'cancelled'
                    : handle.hasReceivedResponse() &&
                        !attemptErrorCode &&
                        attemptSawError
                      ? 'unknown'
                      : 'failed';

              await this.usageService
                .recordCallFinish(usageId, {
                  status: usageStatus,
                  usageAvailable: reported,
                  inputTokens: usageInput,
                  outputTokens: usageOutput,
                  cacheReadTokens: usageCacheRead,
                  cacheWriteTokens: usageCacheWrite,
                  inputPricePerMillion: cfg.inputPricePerMillion,
                  outputPricePerMillion: cfg.outputPricePerMillion,
                  cacheReadPricePerMillion: cfg.cacheReadPricePerMillion,
                  cacheWritePricePerMillion: cfg.cacheWritePricePerMillion,
                  durationMs: callDurationMs,
                  errorCode: attemptErrorCode,
                })
                .catch((err) => {
                  this.logger.warn(
                    `Failed to finish usage record ${usageId}: ${err instanceof Error ? err.message : 'unknown'}`,
                  );
                });
            }

            finalMessage = attemptFinalMessage;

            if (!attemptSawError) {
              break;
            }

            if (activeEntry?.securityFailure) {
              guardedFailure = activeEntry.securityFailure;
              accumulatedText = '';
              if (bufferedErrorEvent) out.push(bufferedErrorEvent);
              break;
            }

            const httpStatus = handle.getLastHttpStatus();
            const isPreConnect = handle.isPreConnectFailure();
            const isOutcomeUnknown =
              !isPreConnect &&
              httpStatus === null &&
              !idleTimeoutHit &&
              !reqTimeoutHit &&
              !taskAbort.signal.aborted;

            const retryReason =
              stepAttempt < maxModelRetries && reservedAttempt < maxModelCalls
                ? classifyModelRetry({
                    httpStatus,
                    errorCode: attemptErrorCode ?? 'UPSTREAM_ERROR',
                    hasEmittedOutput: emittedAnyOutput,
                    isAborted: Boolean(taskAbort.signal.aborted || callOptions?.signal?.aborted),
                    isSecurityTerminated: Boolean(activeEntry?.securityFailure),
                    isBudgetExhausted: reservedAttempt >= maxModelCalls,
                    isPreConnectFailure: isPreConnect,
                    isOutcomeUnknown,
                  })
                : null;

            const remainingAfterAttemptMs = Math.max(
              0,
              taskTimeoutMs - (this.clock.now().getTime() - startedMs),
            );
            const delayMs = retryReason
              ? computeRetryDelayMs({
                  retryIndex: stepAttempt,
                  retryAfterHeader: handle.getRetryAfterHeader(),
                  nowMs: this.clock.now().getTime(),
                  remainingTaskMs: remainingAfterAttemptMs,
                  ...(this.retryRng ? { rng: this.retryRng } : {}),
                })
              : null;

            if (retryReason && delayMs !== null) {
              await this.recordModelRetryingEvent({
                conversationId: task.conversation_id,
                taskId: task.id,
                attemptNumber: reservedAttempt,
                nextAttemptNumber: reservedAttempt + 1,
                delayMs,
                reasonCode: retryReason,
                httpStatus,
              });
              const slept = await abortableSleep(delayMs);
              if (slept) {
                continue;
              }
              const abortCode = taskTimeoutHit ? 'TASK_TIMEOUT' : 'ABORTED';
              guardedFailure ??= {
                code: abortCode,
                messageKey: mapErrorCodeToMessageKey(
                  abortCode,
                  taskTimeoutHit ? 'error' : 'user_cancel',
                ),
                terminationCategory: taskTimeoutHit ? 'error' : 'user_cancel',
                nextStatus: taskTimeoutHit ? 'failed' : 'cancelled',
              };
              const errMsg: AssistantMessage = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: emptyUsage(),
                stopReason: taskTimeoutHit ? 'error' : 'aborted',
                errorMessage: abortCode,
                timestamp: Date.now(),
              };
              finalMessage = errMsg;
              out.push({
                type: 'error',
                reason: taskTimeoutHit ? 'error' : 'aborted',
                error: errMsg,
              });
              break;
            }

            if (attemptErrorCode && !guardedFailure) {
              const isUserCancel = attemptErrorCode === 'ABORTED';
              guardedFailure = {
                code: attemptErrorCode,
                messageKey: mapErrorCodeToMessageKey(
                  attemptErrorCode,
                  isUserCancel ? 'user_cancel' : 'error',
                ),
                terminationCategory: isUserCancel ? 'user_cancel' : 'error',
                nextStatus: isUserCancel ? 'cancelled' : 'failed',
              };
            }
            if (bufferedErrorEvent) {
              out.push(bufferedErrorEvent);
            } else {
              out.push({
                type: 'error',
                reason: attemptErrorReason,
                error: attemptFinalMessage ?? {
                  role: 'assistant',
                  content: [],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: emptyUsage(),
                  stopReason: attemptErrorReason,
                  errorMessage: attemptErrorCode ?? 'UPSTREAM_ERROR',
                  timestamp: Date.now(),
                },
              } as AssistantMessageEvent);
            }
            break;
          }

          out.end(finalMessage ?? undefined);
        })();

        return out;
      };

      const context: AgentContext = {
        messages: [
          {
            role: 'system',
            content: PLAIN_CHAT_SYSTEM_PROMPT,
            timestamp: Date.now(),
          },
        ],
        // Plain chat never loads business tools, data catalogs, or SQL tools.
        tools: [],
      };

      const prompts: AgentMessage[] = [
        {
          role: 'user',
          content: task.input_snapshot.content,
          timestamp: Date.now(),
        },
      ];

      let lastAssistantMessage: AssistantMessage | null = null;
      const onEvent = (event: AgentEvent) => {
        if (activeEntry?.securityFailure) {
          accumulatedText = '';
          return;
        }
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          lastAssistantMessage = event.message as AssistantMessage;
          const fullText = extractSafeAssistantText(event.message.content);
          if (fullText.length > 0 || accumulatedText.length === 0) {
            accumulatedText = fullText;
          }
        }
      };

      await runAgentLoop(
        prompts,
        context,
        {
          model: piModel,
          maxTokens: maxOutputTokens,
          convertToLlm: (messages) => messages,
        },
        onEvent,
        taskAbort.signal,
        streamFn,
      );

      if (activeEntry?.securityFailure) {
        guardedFailure = activeEntry.securityFailure;
        accumulatedText = '';
      }

      // Final eligibility check before exposing assistant content.
      if (!guardedFailure) {
        const postCheck = await this.verifyLiveEligibilityAndConfig(task, executionId);
        if (!postCheck.ok) {
          guardedFailure = postCheck.failure;
          if (postCheck.failure.terminationCategory === 'security') {
            accumulatedText = '';
          }
        }
      }

      const durationMs = this.clock.now().getTime() - startedMs;
      const estimatedCost = lastUsageAvailable ? addExactDecimalCosts(callEstimatedCosts) : null;
      const usageSummary: TaskUsageSummary = {
        usageAvailable: lastUsageAvailable,
        inputTokens: lastUsageAvailable ? totalInputTokens : null,
        outputTokens: lastUsageAvailable ? totalOutputTokens : null,
        cacheReadTokens: lastUsageAvailable ? totalCacheReadTokens : null,
        cacheWriteTokens: lastUsageAvailable ? totalCacheWriteTokens : null,
        currency: lastUsageAvailable ? currency : null,
        estimatedCost,
      };

      if (guardedFailure) {
        const hideContent = guardedFailure.terminationCategory === 'security';
        return await this.finalizeTask({
          taskId: task.id,
          conversationId: task.conversation_id,
          executionId,
          assistantMessageId,
          nextStatus: guardedFailure.nextStatus,
          terminationCategory: guardedFailure.terminationCategory,
          reasonCode: guardedFailure.code,
          errorCode: guardedFailure.code,
          errorMessageKey: guardedFailure.messageKey,
          assistantContent: hideContent ? '' : accumulatedText,
          assistantStatus: hideContent
            ? 'hidden'
            : accumulatedText.length > 0
              ? 'partial'
              : 'failed',
          modelCallsUsed,
          durationMs,
          usageSummary,
        });
      }

      const finalMsg = lastAssistantMessage as AssistantMessage | null;
      if (finalMsg && (finalMsg.stopReason === 'error' || finalMsg.stopReason === 'aborted')) {
        const code = sanitizePiAiErrorCode(finalMsg.errorMessage ?? 'UPSTREAM_ERROR');
        return await this.finalizeTask({
          taskId: task.id,
          conversationId: task.conversation_id,
          executionId,
          assistantMessageId,
          nextStatus: finalMsg.stopReason === 'aborted' ? 'cancelled' : 'failed',
          terminationCategory: finalMsg.stopReason === 'aborted' ? 'user_cancel' : 'error',
          reasonCode: code,
          errorCode: code,
          errorMessageKey: mapErrorCodeToMessageKey(
            code,
            finalMsg.stopReason === 'aborted' ? 'user_cancel' : 'error',
          ),
          assistantContent: accumulatedText,
          assistantStatus: accumulatedText.length > 0 ? 'partial' : 'failed',
          modelCallsUsed,
          durationMs,
          usageSummary,
        });
      }

      return await this.finalizeTask({
        taskId: task.id,
        conversationId: task.conversation_id,
        executionId,
        assistantMessageId,
        nextStatus: 'succeeded',
        terminationCategory: 'normal',
        reasonCode: null,
        errorCode: null,
        errorMessageKey: null,
        assistantContent: accumulatedText,
        assistantStatus: 'completed',
        modelCallsUsed,
        durationMs,
        usageSummary,
      });
    } catch (error) {
      if (activeEntry?.securityFailure) {
        guardedFailure = activeEntry.securityFailure;
        accumulatedText = '';
      }
      const effectiveFailure = guardedFailure;
      const isSecurityFailure = effectiveFailure?.terminationCategory === 'security';
      const code = isSecurityFailure
        ? effectiveFailure.code
        : taskTimeoutHit
          ? 'TASK_TIMEOUT'
          : taskAbort.signal.aborted
            ? 'ABORTED'
            : sanitizePiAiErrorCode(error);
      const isUserCancel = !isSecurityFailure && code === 'ABORTED';
      const durationMs = this.clock.now().getTime() - startedMs;
      if (assistantMessageId) {
        return await this.finalizeTask({
          taskId,
          conversationId: claimed.conversationId,
          executionId,
          assistantMessageId,
          nextStatus: isSecurityFailure
            ? effectiveFailure.nextStatus
            : isUserCancel
              ? 'cancelled'
              : 'failed',
          terminationCategory: isSecurityFailure
            ? 'security'
            : isUserCancel
              ? 'user_cancel'
              : 'error',
          reasonCode: code,
          errorCode: code,
          errorMessageKey: mapErrorCodeToMessageKey(
            code,
            isSecurityFailure ? 'security' : isUserCancel ? 'user_cancel' : 'error',
          ),
          assistantContent: isSecurityFailure ? '' : accumulatedText,
          assistantStatus: isSecurityFailure
            ? 'hidden'
            : accumulatedText.length > 0
              ? 'partial'
              : 'failed',
          modelCallsUsed,
          durationMs,
          usageSummary: {
            usageAvailable: lastUsageAvailable,
            inputTokens: lastUsageAvailable ? totalInputTokens : null,
            outputTokens: lastUsageAvailable ? totalOutputTokens : null,
            cacheReadTokens: lastUsageAvailable ? totalCacheReadTokens : null,
            cacheWriteTokens: lastUsageAvailable ? totalCacheWriteTokens : null,
            currency: lastUsageAvailable ? currency : null,
            estimatedCost: null,
          },
        }).catch(() => null);
      }
      return null;
    } finally {
      if (activeEntry) {
        activeEntry.settled = true;
        if (activeEntry.revalidateTimer) {
          clearInterval(activeEntry.revalidateTimer);
          activeEntry.revalidateTimer = undefined;
        }
        this.activeEntries.delete(taskId);
      }
      if (taskTimeoutTimer) clearTimeout(taskTimeoutTimer);
      options?.signal?.removeEventListener('abort', onExternalAbort);
      this.activeAbortControllers.delete(taskId);
      this.taskAdmission.clearCancelGraceTimer?.(taskId);
    }
  }

  private async verifyLiveEligibilityAndConfig(
    task: TaskSnapshotRow,
    executionId: string,
  ): Promise<
    | {
        ok: true;
        baseUrl: string;
        authMode: ModelProviderAuthMode;
        allowPrivateHttp: boolean;
      }
    | { ok: false; failure: GuardedRunError }
  > {
    // 1. Check task is still running under this executionId.
    const taskStateRows = (await this.db.query(
      `SELECT status, execution_id
       FROM abi_agent_task
       WHERE id = $1
       LIMIT 1`,
      [task.id],
    )) as Array<{ status: TaskStatus; execution_id: string | null }>;
    const liveTask = taskStateRows[0];
    if (!liveTask || liveTask.execution_id !== executionId || liveTask.status !== 'running') {
      return {
        ok: false,
        failure: {
          code: 'ABORTED',
          messageKey: 'task.cancelled',
          terminationCategory: 'user_cancel',
          nextStatus: 'cancelled',
        },
      };
    }

    // 2. Check user is active and still has `chat.use`.
    const hasChatUse = await this.authorization.hasPermissions(task.owner_user_id, ['chat.use']);
    if (!hasChatUse) {
      return {
        ok: false,
        failure: {
          code: 'USER_ACCESS_REVOKED',
          messageKey: 'task.userAccessRevoked',
          terminationCategory: 'security',
          nextStatus: 'failed',
        },
      };
    }

    const cfg = task.config_snapshot;
    // 3. Check provider, model, config versions, and role-based model grant.
    const rows = (await this.db.query(
      `SELECT
         p.status AS provider_status,
         p.config_version AS provider_config_version,
         p.base_url,
         p.auth_mode,
         p.allow_private_http,
         p.protocol,
         m.status AS model_status,
         m.config_version AS model_config_version,
         EXISTS (
           SELECT 1
           FROM abi_resource_grant rg
           INNER JOIN abi_role_member rm ON rm.role_id = rg.subject_id
           WHERE rg.revoked_at IS NULL
             AND rg.subject_type = 'role'
             AND rg.resource_kind = 'model'
             AND rg.action = 'use'
             AND rg.resource_id = m.id::text
             AND rm.user_id = $3
         ) AS has_grant
       FROM abi_model m
       INNER JOIN abi_model_provider p ON p.id = m.provider_id
       WHERE m.id = $1 AND p.id = $2
       LIMIT 1`,
      [cfg.modelId, cfg.providerId, task.owner_user_id],
    )) as LiveProviderModelRow[];

    const live = rows[0];
    if (!live || live.provider_status !== 'active' || live.model_status !== 'active') {
      return {
        ok: false,
        failure: {
          code: 'MODEL_DISABLED',
          messageKey: 'task.securityTerminated',
          terminationCategory: 'security',
          nextStatus: 'failed',
        },
      };
    }

    if (
      live.protocol !== cfg.protocol ||
      Number(live.provider_config_version) !== Number(cfg.providerConfigVersion) ||
      Number(live.model_config_version) !== Number(cfg.modelConfigVersion)
    ) {
      return {
        ok: false,
        failure: {
          code: 'PROVIDER_CONFIG_CHANGED',
          messageKey: 'task.configChanged',
          terminationCategory: 'security',
          nextStatus: 'failed',
        },
      };
    }

    if (!live.has_grant) {
      return {
        ok: false,
        failure: {
          code: 'MODEL_ACCESS_REVOKED',
          messageKey: 'task.modelAccessRevoked',
          terminationCategory: 'security',
          nextStatus: 'failed',
        },
      };
    }

    return {
      ok: true,
      baseUrl: live.base_url,
      authMode: live.auth_mode,
      allowPrivateHttp: Boolean(live.allow_private_http),
    };
  }

  private async recordModelRetryingEvent(input: {
    readonly conversationId: string;
    readonly taskId: string;
    readonly attemptNumber: number;
    readonly nextAttemptNumber: number;
    readonly delayMs: number;
    readonly reasonCode: string;
    readonly httpStatus: number | null;
  }): Promise<void> {
    const nowIso = this.clock.now().toISOString();
    try {
      await this.db.runInTransaction(async (manager) => {
        const seqRows = extractRows<{ next_event_seq: number }>(
          await manager.query(
            `UPDATE abi_agent_task
             SET next_event_seq = next_event_seq + 1,
                 updated_at = $2
             WHERE id = $1
             RETURNING next_event_seq`,
            [input.taskId, nowIso],
          ),
        );
        const seq = Number(seqRows[0]?.next_event_seq ?? 1) - 1;
        await manager.query(
          `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
           VALUES ($1, $2, $3, 'model.retrying', $4::jsonb, $5)`,
          [
            input.conversationId,
            input.taskId,
            seq,
            JSON.stringify({
              taskId: input.taskId,
              attemptNumber: input.attemptNumber,
              nextAttemptNumber: input.nextAttemptNumber,
              delayMs: input.delayMs,
              reasonCode: input.reasonCode,
              httpStatus: input.httpStatus,
            }),
            nowIso,
          ],
        );
      });
    } catch (error) {
      this.logger.warn(
        `Failed to persist model.retrying event for ${input.taskId}: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }

  private async reserveModelCallBudget(
    taskId: string,
    executionId: string,
    maxModelCalls: number,
  ): Promise<number | null> {
    const rows = extractRows<{ model_calls_used: number }>(
      await this.db.query(
        `UPDATE abi_agent_task
         SET model_calls_used = model_calls_used + 1,
             updated_at = $4
         WHERE id = $1
           AND execution_id = $2
           AND status = 'running'
           AND model_calls_used < $3
         RETURNING model_calls_used`,
        [taskId, executionId, maxModelCalls, this.clock.now().toISOString()],
      ),
    );
    const used = rows[0]?.model_calls_used;
    return typeof used === 'number' ? used : null;
  }

  private async finalizeTask(input: {
    readonly taskId: string;
    readonly conversationId: string;
    readonly executionId: string;
    readonly assistantMessageId: string;
    readonly nextStatus: 'succeeded' | 'failed' | 'cancelled';
    readonly terminationCategory: TaskTerminationCategory;
    readonly reasonCode: string | null;
    readonly errorCode: string | null;
    readonly errorMessageKey: string | null;
    readonly assistantContent: string;
    readonly assistantStatus: 'completed' | 'partial' | 'hidden' | 'failed';
    readonly modelCallsUsed: number;
    readonly durationMs: number;
    readonly usageSummary: TaskUsageSummary;
  }): Promise<TaskStatus | null> {
    const nowIso = this.clock.now().toISOString();
    const eventType =
      input.nextStatus === 'succeeded'
        ? 'task.succeeded'
        : input.nextStatus === 'cancelled'
          ? 'task.cancelled'
          : 'task.failed';

    return this.db.runInTransaction(async (manager) => {
      const updated = extractRows<{ next_event_seq: number; status: TaskStatus }>(
        await manager.query(
          `UPDATE abi_agent_task
           SET status = $3,
               reason_code = $4,
               termination_category = $5,
               last_error_code = $6,
               last_error_message_key = $7,
               finished_at = $8,
               next_event_seq = next_event_seq + 1,
               updated_at = $8
           WHERE id = $1
             AND execution_id = $2
             AND status IN ('running', 'cancelling')
           RETURNING next_event_seq, status`,
          [
            input.taskId,
            input.executionId,
            input.nextStatus,
            input.reasonCode,
            input.terminationCategory,
            input.errorCode,
            input.errorMessageKey,
            nowIso,
          ],
        ),
      );

      const row = updated[0];
      if (!row) {
        return null;
      }

      const eventSeq = Number(row.next_event_seq) - 1;
      const safeContent = input.assistantStatus === 'hidden' ? '' : input.assistantContent;

      await manager.query(
        `UPDATE abi_agent_message
         SET status = $2,
             content = $3,
             covered_event_seq = $4,
             updated_at = $5
         WHERE id = $1`,
        [input.assistantMessageId, input.assistantStatus, safeContent, eventSeq, nowIso],
      );

      await manager.query(
        `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [
          input.conversationId,
          input.taskId,
          eventSeq,
          eventType,
          JSON.stringify({
            taskId: input.taskId,
            assistantMessageId: input.assistantMessageId,
            status: input.nextStatus,
            reasonCode: input.reasonCode,
            terminationCategory: input.terminationCategory,
            modelCallsUsed: input.modelCallsUsed,
            durationMs: Math.max(0, Math.round(input.durationMs)),
            errorCode: input.errorCode,
            errorMessageKey: input.errorMessageKey,
            usage: input.usageSummary,
          }),
          nowIso,
        ],
      );

      if (input.terminationCategory === 'security') {
        await this.audit?.recordOperation(
          {
            occurredAt: new Date(nowIso),
            actorUserId: null,
            actorUsername: null,
            action: 'task.security_terminated',
            resourceKind: 'task',
            resourceId: input.taskId,
            outcome: 'denied',
            detail: {
              conversationId: input.conversationId,
              executionId: input.executionId,
              reasonCode: input.reasonCode,
              status: input.nextStatus,
            },
          },
          manager,
        );
      }

      await manager.query(
        `UPDATE abi_agent_conversation
         SET last_activity_at = $2, updated_at = $2
         WHERE id = $1`,
        [input.conversationId, nowIso],
      );

      this.taskAdmission.clearCancelGraceTimer?.(input.taskId);
      return row.status;
    });
  }
}

function sanitizeAssistantMessage(message: AssistantMessage): AssistantMessage {
  return {
    ...message,
    content: Array.isArray(message.content)
      ? message.content.filter((part) => part && part.type === 'text')
      : [],
  };
}
