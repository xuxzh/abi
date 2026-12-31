import {
  ExplorationConfirmedContextSchema,
  TASK_MAX_MODEL_CALLS,
  TASK_MAX_MODEL_RETRIES,
  TASK_MAX_OUTPUT_TOKENS,
  TASK_MAX_TOOL_CALLS,
  TASK_MAX_TOOL_CALLS_CEILING,
  TASK_MODEL_REQUEST_TIMEOUT_MS,
  TASK_SSE_SNAPSHOT_BYTES,
  TASK_SSE_SNAPSHOT_INTERVAL_MS,
  TASK_TIMEOUT_MS,
  TASK_UPSTREAM_IDLE_TIMEOUT_MS,
  resolveEffectiveColumnEgress,
  type ApprovedScopeColumnRef,
  type ColumnEgressMode,
  type ColumnMaskingRule,
  type DataSourceEgressPolicy,
  type DataSourceScope,
  type DataSourceScopeMode,
  type EgressModesAppliedMap,
  type ExplorationClarificationRequestedPayload,
  type ExplorationConfirmedContext,
  type ExplorationEgressDecision,
  type ExplorationPresentationReadyPayload,
  type ExplorationQueryExecutedPayload,
  type ModelCurrency,
  type ModelProviderAuthMode,
  type ModelProviderProtocol,
  type PinnedSkillSnapshot,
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
import { Inject, Injectable, Logger, NotFoundException, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';
import { unpackMutationRows } from '../core/database/pg-helpers.js';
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
  MAX_CONTEXT_QA_PAIRS,
  PLAIN_CHAT_SYSTEM_PROMPT,
  buildExplorationSystemPrompt,
  buildHistoryPolicyPlaceholder,
  buildModelContextMessages,
  extractSafeAssistantText,
  formatConfirmedContextPrompt,
  type CompletedQaPair,
  type HistoryRedactionReason,
} from './agent-prompt.js';
import { DataSourceSchemaService, scopeRefKey } from '../data/data-source-schema.service.js';
import { generateTaskEgressSalt } from '../data/egress-gate.js';
import { ExplorationToolsService } from './exploration-tools.service.js';
import { SkillCatalogService } from './skill-catalog.service.js';
import {
  EXECUTION_SHUTDOWN_BUDGET_MS,
  ExecutionLockService,
} from './execution-lock.service.js';
import {
  TaskAdmissionService,
  type TaskAborter,
  type TaskDispatcher,
} from './task-admission.service.js';
import { TaskEventStreamService } from './task-event-stream.service.js';
import {
  ToolRegistry,
  createGuardedAgentTools,
  type SanitizedToolEvent,
} from './tool-runtime.js';

interface TaskSnapshotRow {
  id: string;
  conversation_id: string;
  owner_user_id: string;
  client_request_id: string;
  status: TaskStatus;
  execution_id: string | null;
  input_snapshot: {
    content: string;
    effectiveContent?: string;
    action?: string;
    relatedUserContent?: string | null;
    explicitSkillId?: string | null;
    historyMode?: string | null;
    relatedTaskId?: string | null;
    contextStartTaskId?: string | null;
    contextStartAt?: string | null;
    dataSourceScope?: DataSourceScope | null;
    confirmedContext?: ExplorationConfirmedContext | null;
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
    skill?: PinnedSkillSnapshot | null;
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
  readonly nextStatus: 'failed' | 'cancelled' | 'interrupted';
}

const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
} as const;

const SHUTDOWN_DRAIN_MS = EXECUTION_SHUTDOWN_BUDGET_MS;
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
    if (errorCode === 'SKILL_INTEGRITY_FAILED') {
      return 'task.skillIntegrityFailed';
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
  private readonly subscriptionClosers = new Set<() => void>();
  private unsubscribeInvalidation?: () => void;
  private securityRevalidateIntervalMs = SECURITY_REVALIDATE_INTERVAL_MS;
  private retryRng?: () => number;
  private shuttingDown = false;
  private unregisterLockLost: (() => void) | null = null;

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(TaskAdmissionService) private readonly taskAdmission: TaskAdmissionService,
    @Inject(AuthorizationService) private readonly authorization: AuthorizationService,
    @Inject(ModelSecretService) private readonly secrets: ModelSecretService,
    @Inject(ModelUsageService) private readonly usageService: ModelUsageService,
    @Inject(PiAiClientService) private readonly piAi: PiAiClientService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Optional() @Inject(SkillCatalogService) private readonly skillCatalog?: SkillCatalogService,
    @Optional() @Inject(ToolRegistry) private readonly toolRegistry?: ToolRegistry,
    @Optional()
    @Inject(SecurityInvalidationService)
    private readonly invalidation?: SecurityInvalidationService,
    @Optional()
    @Inject(AuditWriteService)
    private readonly audit?: AuditWriteService,
    @Optional()
    @Inject(ExecutionLockService)
    private readonly executionLock?: ExecutionLockService,
    @Optional()
    @Inject(TaskEventStreamService)
    private readonly streams?: TaskEventStreamService,
    @Optional()
    @Inject(APP_CONFIG)
    private readonly config?: AppConfig,
    @Optional()
    @Inject(ExplorationToolsService)
    private readonly explorationTools?: ExplorationToolsService,
    @Optional()
    @Inject(DataSourceSchemaService)
    private readonly dataSourceSchema?: DataSourceSchemaService,
  ) {}

  onModuleInit(): void {
    this.taskAdmission.setDispatcherIfUnset(this);
    this.taskAdmission.setAborterIfUnset(this);
    this.unsubscribeInvalidation = this.invalidation?.subscribe((event) => {
      this.handleSecurityInvalidation(event);
    });
    if (this.executionLock) {
      this.executionLock.registerShutdownHook((remainingMs) => this.drainForShutdown(remainingMs));
      this.unregisterLockLost = this.executionLock.onLockLost(() => {
        this.shuttingDown = true;
        for (const controller of this.activeAbortControllers.values()) {
          controller.abort(new Error('LOCK_LOST'));
        }
        this.closeSubscriptions();
      });
    }
  }

  registerSubscriptionCloser(closer: () => void): () => void {
    this.subscriptionClosers.add(closer);
    return () => {
      this.subscriptionClosers.delete(closer);
    };
  }

  private closeSubscriptions(): void {
    for (const close of this.subscriptionClosers) {
      try {
        close();
      } catch {
        // Ignore individual subscriber close errors during shutdown/lock loss.
      }
    }
    this.subscriptionClosers.clear();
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
      case 'session_revoked':
        // Ordinary session logout/revocation disconnects SSE only; eligible tasks keep running (ADR 0004 Q35).
        return false;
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
        // Immediately purge buffered deltas and close live SSE streams (ADR 0004 Q54),
        // without waiting for an in-flight upstream request to unwind.
        this.streams?.terminateTaskForSecurity(entry.task.id, entry.task.conversation_id);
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
    if (this.shuttingDown || (this.executionLock && !this.executionLock.isAccepting())) {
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

  async drainForShutdown(budgetMs: number = SHUTDOWN_DRAIN_MS): Promise<void> {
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
      controller.abort(new Error('PROCESS_SHUTDOWN'));
    }
    if (this.activeExecutions.size > 0 && budgetMs > 0) {
      const drain = Promise.allSettled([...this.activeExecutions.values()]);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        drain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, budgetMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    this.closeSubscriptions();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.unregisterLockLost) {
      this.unregisterLockLost();
      this.unregisterLockLost = null;
    }
    // When ExecutionLockService is present it invokes drainForShutdown before releasing the lock.
    // Keep this fallback for standalone tests without ExecutionLockService.
    if (!this.executionLock) {
      await this.drainForShutdown(SHUTDOWN_DRAIN_MS);
    }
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
    let streamedText = '';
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
    let snapshotTimer: NodeJS.Timeout | undefined;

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
      const startedMeta = await this.db.runInTransaction(async (manager) => {
        const msgRows = (await manager.query(
          `INSERT INTO abi_agent_message (
             conversation_id, task_id, owner_user_id, role, status, content, covered_event_seq, created_at, updated_at
           )
           VALUES ($1, $2, $3, 'assistant', 'streaming', '', 0, $4, $4)
           RETURNING id`,
          [task.conversation_id, task.id, task.owner_user_id, nowIso],
        )) as Array<{ id: string }>;

        const msgId = msgRows[0]!.id;

        const seqRows = unpackMutationRows<{ next_event_seq: number }>(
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
        const startedPayload = {
          taskId: task.id,
          conversationId: task.conversation_id,
          modelId: cfg.modelId,
          providerId: cfg.providerId,
          startedAt: nowIso,
        };
        const msgStartedPayload = {
          taskId: task.id,
          messageId: msgId,
          role: 'assistant' as const,
        };

        await manager.query(
          `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
           VALUES
             ($1, $2, $3, 'task.started', $4::jsonb, $7),
             ($1, $2, $5, 'message.started', $6::jsonb, $7)`,
          [
            task.conversation_id,
            task.id,
            startedSeq,
            JSON.stringify(startedPayload),
            msgStartedSeq,
            JSON.stringify(msgStartedPayload),
            nowIso,
          ],
        );

        return { msgId, startedSeq, msgStartedSeq, startedPayload, msgStartedPayload };
      });

      assistantMessageId = startedMeta.msgId;
      this.streams?.publishPersistedEvent({
        conversationId: task.conversation_id,
        taskId: task.id,
        seq: startedMeta.startedSeq,
        eventType: 'task.started',
        payload: startedMeta.startedPayload,
        at: nowIso,
      });
      this.streams?.publishPersistedEvent({
        conversationId: task.conversation_id,
        taskId: task.id,
        seq: startedMeta.msgStartedSeq,
        eventType: 'message.started',
        payload: startedMeta.msgStartedPayload,
        at: nowIso,
      });

      let lastSnapshotAtMs = this.clock.now().getTime();
      let bytesSinceSnapshot = 0;
      let lastDeltaSeq = startedMeta.msgStartedSeq;
      let lastFlushedSeq = startedMeta.msgStartedSeq;
      let snapshotInFlight = false;
      let pendingSnapshot = false;
      const flushSnapshot = (force: boolean) => {
        if (!assistantMessageId || activeEntry?.securityFailure || activeEntry?.settled) {
          return;
        }
        if (lastDeltaSeq <= lastFlushedSeq && !force) {
          return;
        }
        if (snapshotInFlight) {
          pendingSnapshot = true;
          return;
        }
        const nowMs = this.clock.now().getTime();
        if (
          !force &&
          nowMs - lastSnapshotAtMs < TASK_SSE_SNAPSHOT_INTERVAL_MS &&
          bytesSinceSnapshot < TASK_SSE_SNAPSHOT_BYTES
        ) {
          return;
        }
        snapshotInFlight = true;
        pendingSnapshot = false;
        lastSnapshotAtMs = nowMs;
        bytesSinceSnapshot = 0;
        const snapshotContent = accumulatedText;
        const coveredSeq = lastDeltaSeq;
        lastFlushedSeq = coveredSeq;
        const msgId = assistantMessageId;
        void this.db
          .query(
            `UPDATE abi_agent_message
             SET content = $2,
                 covered_event_seq = GREATEST(covered_event_seq, $3),
                 updated_at = $4
             WHERE id = $1 AND status = 'streaming'`,
            [msgId, snapshotContent, coveredSeq, this.clock.now().toISOString()],
          )
          .catch((err) => {
            this.logger.warn(
              `Snapshot flush failed for message ${msgId}: ${err instanceof Error ? err.message : 'unknown'}`,
            );
          })
          .finally(() => {
            snapshotInFlight = false;
            if (pendingSnapshot && !activeEntry?.securityFailure && !activeEntry?.settled) {
              flushSnapshot(true);
            }
          });
      };
      // Ensure time-based snapshot flush fires within 1s even when upstream pauses after a small delta.
      snapshotTimer = setInterval(() => {
        if (lastDeltaSeq > lastFlushedSeq) {
          flushSnapshot(false);
        }
      }, TASK_SSE_SNAPSHOT_INTERVAL_MS);
      snapshotTimer.unref?.();

      // Resolve effective conversation dataSourceScope (defaulting fail-closed to 'none').
      const dataSourceScope = await this.resolveTaskDataSourceScope(task);
      const isExplorationMode = dataSourceScope.mode !== 'none';
      const baseSystemPrompt = isExplorationMode
        ? buildExplorationSystemPrompt(dataSourceScope)
        : PLAIN_CHAT_SYSTEM_PROMPT;

      // On-demand skill loading with strict SHA-256 & path containment re-verification.
      let systemPrompt = baseSystemPrompt;
      if (isExplorationMode) {
        const confirmedContext = await this.resolveTaskConfirmedContext(task);
        const confirmedBlock = formatConfirmedContextPrompt(confirmedContext);
        if (confirmedBlock) {
          systemPrompt = `${systemPrompt}\n\n${confirmedBlock}`;
        }
      }
      const effectiveUserContent = task.input_snapshot.effectiveContent ?? task.input_snapshot.content;
      if (cfg.skill) {
        if (!this.skillCatalog) {
          guardedFailure = {
            code: 'SKILL_INTEGRITY_FAILED',
            messageKey: 'task.skillIntegrityFailed',
            terminationCategory: 'security',
            nextStatus: 'failed',
          };
          return await this.finalizeTask({
            taskId: task.id,
            conversationId: task.conversation_id,
            executionId,
            assistantMessageId,
            nextStatus: 'failed',
            terminationCategory: 'security',
            reasonCode: guardedFailure.code,
            errorCode: guardedFailure.code,
            errorMessageKey: guardedFailure.messageKey,
            assistantContent: '',
            assistantStatus: 'hidden',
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
        try {
          const verifiedBody = this.skillCatalog.loadVerifiedSkillBody(cfg.skill);
          systemPrompt = `${baseSystemPrompt}\n\n## Active Skill: ${cfg.skill.id}@${cfg.skill.version}\n\n${verifiedBody}`;
        } catch {
          guardedFailure = {
            code: 'SKILL_INTEGRITY_FAILED',
            messageKey: 'task.skillIntegrityFailed',
            terminationCategory: 'security',
            nextStatus: 'failed',
          };
          return await this.finalizeTask({
            taskId: task.id,
            conversationId: task.conversation_id,
            executionId,
            assistantMessageId,
            nextStatus: 'failed',
            terminationCategory: 'security',
            reasonCode: guardedFailure.code,
            errorCode: guardedFailure.code,
            errorMessageKey: guardedFailure.messageKey,
            assistantContent: '',
            assistantStatus: 'hidden',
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
      }

      // Load compliant completed Q&A history strictly scoped to this conversation and context epoch.
      const historyPairs =
        task.input_snapshot.historyMode === 'current_turn_only'
          ? []
          : await this.loadCompliantHistoryPairs(task);

      const effectivePromptContent =
        task.input_snapshot.action === 'regenerate' && task.input_snapshot.relatedUserContent
          ? task.input_snapshot.relatedUserContent
          : effectiveUserContent;

      // Pre-flight context window enforcement (reserves output + safety margin, trims oldest whole pairs).
      const contextResult = buildModelContextMessages({
        systemPrompt,
        historyPairs,
        currentUserContent: effectivePromptContent,
        contextWindowTokens: cfg.contextWindowTokens,
        maxOutputTokens,
        maxHistoryPairs: MAX_CONTEXT_QA_PAIRS,
      });
      if (!contextResult.fits) {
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
            // 1. Check lock loss, security termination, cancellation, shutdown, or task timeout before touching DB or outbound.
            if (this.executionLock && !this.executionLock.isLockHeld()) {
              guardedFailure ??= {
                code: 'LOCK_LOST',
                messageKey: 'task.interrupted',
                terminationCategory: 'restart',
                nextStatus: 'interrupted',
              };
              const errMsg: AssistantMessage = {
                role: 'assistant',
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: emptyUsage(),
                stopReason: 'aborted',
                errorMessage: 'LOCK_LOST',
                timestamp: Date.now(),
              };
              finalMessage = errMsg;
              out.push({ type: 'error', reason: 'aborted', error: errMsg });
              break;
            }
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
                  streamedText = '';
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
                  if (event.type === 'text_delta' && typeof event.delta === 'string') {
                    streamedText += event.delta;
                    accumulatedText += event.delta;
                    if (
                      assistantMessageId &&
                      event.delta.length > 0 &&
                      !activeEntry?.securityFailure
                    ) {
                      lastDeltaSeq =
                        this.streams?.emitDelta(
                          task.conversation_id,
                          task.id,
                          assistantMessageId,
                          event.delta,
                        ) ?? lastDeltaSeq;
                      bytesSinceSnapshot += Buffer.byteLength(event.delta, 'utf8');
                      flushSnapshot(false);
                    }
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
                          : this.shuttingDown
                            ? 'PROCESS_SHUTDOWN'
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
              streamedText = '';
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
                    isAborted: Boolean(
                      taskAbort.signal.aborted || callOptions?.signal?.aborted || this.shuttingDown,
                    ),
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
              const isShutdown = this.shuttingDown;
              const abortCode = taskTimeoutHit
                ? 'TASK_TIMEOUT'
                : isShutdown
                  ? 'PROCESS_SHUTDOWN'
                  : 'ABORTED';
              guardedFailure ??= {
                code: abortCode,
                messageKey: isShutdown
                  ? 'task.interrupted'
                  : mapErrorCodeToMessageKey(
                      abortCode,
                      taskTimeoutHit ? 'error' : 'user_cancel',
                    ),
                terminationCategory: taskTimeoutHit
                  ? 'error'
                  : isShutdown
                    ? 'restart'
                    : 'user_cancel',
                nextStatus: taskTimeoutHit ? 'failed' : isShutdown ? 'interrupted' : 'cancelled',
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
              const isShutdown = attemptErrorCode === 'PROCESS_SHUTDOWN';
              const isUserCancel = attemptErrorCode === 'ABORTED';
              guardedFailure = {
                code: attemptErrorCode,
                messageKey: isShutdown
                  ? 'task.interrupted'
                  : mapErrorCodeToMessageKey(
                      attemptErrorCode,
                      isUserCancel ? 'user_cancel' : 'error',
                    ),
                terminationCategory: isShutdown
                  ? 'restart'
                  : isUserCancel
                    ? 'user_cancel'
                    : 'error',
                nextStatus: isShutdown ? 'interrupted' : isUserCancel ? 'cancelled' : 'failed',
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

      const maxToolCalls = Math.min(
        Math.max(0, cfg.budgets?.maxToolCalls ?? TASK_MAX_TOOL_CALLS),
        TASK_MAX_TOOL_CALLS_CEILING,
      );
      const initialPermissions = await this.resolveEffectivePermissions(task.owner_user_id);
      const taskSalt = generateTaskEgressSalt();
      let clarificationRequested = false;
      const ownerUsername = isExplorationMode
        ? await this.resolveOwnerUsername(task.owner_user_id)
        : '';

      const filteredSpecs = this.toolRegistry
        ? this.toolRegistry.filterForTask({
            permissions: initialPermissions,
            resourceScopes: [],
            dataSourceScope,
            allowTestTools: this.config?.nodeEnv === 'test',
          })
        : [];
      const guardedTools = createGuardedAgentTools({
        specs: filteredSpecs,
        permissions: async () => this.resolveEffectivePermissions(task.owner_user_id),
        resourceScopes: async () => [],
        maxToolCalls,
        maxReadOnlyConcurrency: 2,
        reserveBudget: async (cap) => this.reserveToolCallBudget(task.id, executionId, cap),
        recordEvent: async (evt) => this.recordToolEvent(task.conversation_id, task.id, evt),
        shouldTerminateAfterCall: () => clarificationRequested,
        liveCheck:
          isExplorationMode && this.explorationTools
            ? async (spec, parsedArgs) => {
                if (spec.isTestOnly) return { ok: true };
                return this.explorationTools!.verifyLiveToolAccess({
                  spec,
                  parsedArgs,
                  userId: task.owner_user_id,
                  username: ownerUsername,
                  taskId: task.id,
                  dataSourceScope,
                });
              }
            : undefined,
        runtime: {
          conversationId: task.conversation_id,
          taskId: task.id,
          ownerUserId: task.owner_user_id,
          ownerUsername,
          modelId: cfg.modelId,
          providerId: cfg.providerId,
          taskSalt,
          dataSourceScope,
          onQueryExecuted: async (payload) => {
            await this.recordPersistedTaskEvent(
              task.conversation_id,
              task.id,
              'exploration.query_executed',
              payload,
            );
          },
          onPresentationReady: async (payload) => {
            await this.recordPersistedTaskEvent(
              task.conversation_id,
              task.id,
              'exploration.presentation_ready',
              payload,
            );
          },
          onClarificationRequested: async (_clarificationId, payload) => {
            clarificationRequested = true;
            if (payload) {
              await this.recordPersistedTaskEvent(
                task.conversation_id,
                task.id,
                'exploration.clarification_requested',
                payload,
              );
            }
          },
        },
        signal: taskAbort.signal,
      });

      const nowTs = Date.now();
      const contextMessages: AgentMessage[] = contextResult.messages
        .slice(0, -1)
        .map((msg) => {
          if (msg.role === 'system') {
            return { role: 'system', content: msg.content, timestamp: nowTs };
          }
          if (msg.role === 'assistant') {
            return {
              role: 'assistant',
              content: [{ type: 'text', text: msg.content }],
              api: piApi,
              provider: cfg.providerId,
              model: cfg.upstreamModelId,
              usage: emptyUsage(),
              stopReason: 'stop',
              timestamp: nowTs,
            };
          }
          return { role: 'user', content: msg.content, timestamp: nowTs };
        });

      const context: AgentContext = {
        messages: contextMessages,
        tools: guardedTools.tools,
      };

      const prompts: AgentMessage[] = [
        {
          role: 'user',
          content: effectivePromptContent,
          timestamp: nowTs,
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
          toolExecution: 'parallel',
          beforeToolCall: guardedTools.beforeToolCall,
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

      const safePartialText = accumulatedText.length > 0 ? accumulatedText : streamedText;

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
          assistantContent: hideContent ? '' : safePartialText,
          assistantStatus: hideContent
            ? 'hidden'
            : safePartialText.length > 0
              ? 'partial'
              : 'failed',
          modelCallsUsed,
          durationMs,
          usageSummary,
        });
      }

      const finalMsg = lastAssistantMessage as AssistantMessage | null;
      if (finalMsg && (finalMsg.stopReason === 'error' || finalMsg.stopReason === 'aborted')) {
        const isShutdown = this.shuttingDown;
        const code = isShutdown
          ? 'PROCESS_SHUTDOWN'
          : sanitizePiAiErrorCode(finalMsg.errorMessage ?? 'UPSTREAM_ERROR');
        return await this.finalizeTask({
          taskId: task.id,
          conversationId: task.conversation_id,
          executionId,
          assistantMessageId,
          nextStatus: isShutdown
            ? 'interrupted'
            : finalMsg.stopReason === 'aborted'
              ? 'cancelled'
              : 'failed',
          terminationCategory: isShutdown
            ? 'restart'
            : finalMsg.stopReason === 'aborted'
              ? 'user_cancel'
              : 'error',
          reasonCode: code,
          errorCode: code,
          errorMessageKey: isShutdown
            ? 'task.interrupted'
            : mapErrorCodeToMessageKey(
                code,
                finalMsg.stopReason === 'aborted' ? 'user_cancel' : 'error',
              ),
          assistantContent: safePartialText,
          assistantStatus: safePartialText.length > 0 ? 'partial' : 'failed',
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
        reasonCode: clarificationRequested ? 'clarification_required' : null,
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
      if (snapshotTimer) clearInterval(snapshotTimer);
      if (taskTimeoutTimer) clearTimeout(taskTimeoutTimer);
      options?.signal?.removeEventListener('abort', onExternalAbort);
      this.activeAbortControllers.delete(taskId);
      this.taskAdmission.clearCancelGraceTimer?.(taskId);
    }
  }

  private async resolveTaskDataSourceScope(task: TaskSnapshotRow): Promise<DataSourceScope> {
    const snap = task.input_snapshot.dataSourceScope;
    if (snap && snap.mode === 'none') {
      return { mode: 'none' };
    }
    if (snap && snap.mode === 'authorized_all') {
      return { mode: 'authorized_all' };
    }
    if (snap && snap.mode === 'single' && typeof snap.dataSourceId === 'string') {
      return { mode: 'single', dataSourceId: snap.dataSourceId };
    }
    const rows = (await this.db.query(
      `SELECT active_data_source_mode, active_data_source_id
       FROM abi_agent_conversation
       WHERE id = $1
       LIMIT 1`,
      [task.conversation_id],
    )) as Array<{
      active_data_source_mode?: DataSourceScopeMode | null;
      active_data_source_id?: string | null;
    }>;
    const conv = rows[0];
    if (conv?.active_data_source_mode === 'authorized_all') {
      return { mode: 'authorized_all' };
    }
    if (conv?.active_data_source_mode === 'single' && conv.active_data_source_id) {
      return { mode: 'single', dataSourceId: conv.active_data_source_id };
    }
    return { mode: 'none' };
  }

  private async resolveTaskConfirmedContext(
    task: TaskSnapshotRow,
  ): Promise<ExplorationConfirmedContext | null> {
    if (task.input_snapshot.confirmedContext) {
      const parsed = ExplorationConfirmedContextSchema.safeParse(
        task.input_snapshot.confirmedContext,
      );
      return parsed.success ? parsed.data : null;
    }
    const rows = (await this.db.query(
      `SELECT confirmed_context
       FROM abi_agent_conversation
       WHERE id = $1
       LIMIT 1`,
      [task.conversation_id],
    )) as Array<{ confirmed_context?: unknown }>;
    const parsed = ExplorationConfirmedContextSchema.safeParse(rows[0]?.confirmed_context);
    return parsed.success ? parsed.data : null;
  }

  /**
   * Re-verifies every historical turn that produced an Exploration Result against
   * the user's live `data_source.use` permission, live Resource Grant, active status,
   * Approved Scope / drift status, and latest Egress Policy (ADR 0005 Q14).
   * Failing turns have their assistant content replaced with a zero-value policy placeholder.
   */
  private async revalidateExplorationHistoryPairs(
    ownerUserId: string,
    pairs: CompletedQaPair[],
  ): Promise<CompletedQaPair[]> {
    if (pairs.length === 0) return pairs;
    const taskIds = pairs.map((p) => p.taskId);
    const resultRows = (await this.db.query(
      `SELECT task_id, data_source_id, referenced_columns, egress_decision, egress_modes_applied
       FROM abi_exploration_query_result
       WHERE task_id = ANY($1::uuid[])
         AND owner_user_id = $2`,
      [taskIds, ownerUserId],
    )) as Array<{
      task_id: string;
      data_source_id: string | null;
      referenced_columns: ApprovedScopeColumnRef[] | null;
      egress_decision: ExplorationEgressDecision;
      egress_modes_applied: EgressModesAppliedMap | null;
    }>;

    if (!Array.isArray(resultRows) || resultRows.length === 0) {
      return pairs;
    }

    const byTaskId = new Map<string, typeof resultRows>();
    for (const row of resultRows) {
      const list = byTaskId.get(row.task_id) ?? [];
      list.push(row);
      byTaskId.set(row.task_id, list);
    }

    const hasExplorePerm = await this.authorization.hasPermissions(ownerUserId, [
      'chat.use',
      'data_source.use',
    ]);

    type DsCheckState =
      | { readonly ok: false; readonly reason: HistoryRedactionReason; readonly livePolicy?: DataSourceEgressPolicy }
      | {
          readonly ok: true;
          readonly egressPolicy: DataSourceEgressPolicy;
          readonly activeKeys: Set<string>;
          readonly driftedKeys: Set<string>;
          readonly blockedKeys: Set<string>;
          readonly effectiveByKey: Map<
            string,
            { readonly effectiveMode: ColumnEgressMode; readonly maskingRule: ColumnMaskingRule | null }
          >;
        };

    const dsCache = new Map<string, DsCheckState>();
    const checkDataSource = async (dsId: string): Promise<DsCheckState> => {
      const cached = dsCache.get(dsId);
      if (cached) return cached;

      if (!hasExplorePerm) {
        const res: DsCheckState = { ok: false, reason: 'permission_denied' };
        dsCache.set(dsId, res);
        return res;
      }

      const hasGrant = await this.authorization.hasResourceAccess({
        userId: ownerUserId,
        requiredPermission: 'data_source.use',
        resourceKind: 'data_source',
        resourceId: dsId,
        action: 'use',
      });
      if (!hasGrant) {
        const res: DsCheckState = { ok: false, reason: 'permission_denied' };
        dsCache.set(dsId, res);
        return res;
      }

      if (this.dataSourceSchema) {
        try {
          const catalog = await this.dataSourceSchema.loadApprovedActiveCatalog(dsId);
          if (catalog.status !== 'active') {
            const res: DsCheckState = {
              ok: false,
              reason: 'data_source_inactive',
              livePolicy: catalog.egressPolicy,
            };
            dsCache.set(dsId, res);
            return res;
          }
          const activeKeys = new Set<string>();
          const blockedKeys = new Set<string>();
          const effectiveByKey = new Map<
            string,
            { readonly effectiveMode: ColumnEgressMode; readonly maskingRule: ColumnMaskingRule | null }
          >();
          for (const entry of catalog.activeEntries) {
            const key = scopeRefKey(entry);
            activeKeys.add(key);
            const eff = resolveEffectiveColumnEgress(
              catalog.egressPolicy,
              entry.egressMode,
              entry.maskingRule,
            );
            effectiveByKey.set(key, eff);
            if (eff.effectiveMode === 'block_egress') {
              blockedKeys.add(key);
            }
          }
          const driftedKeys = new Set(catalog.driftedEntries.map((entry) => scopeRefKey(entry)));
          const res: DsCheckState = {
            ok: true,
            egressPolicy: catalog.egressPolicy,
            activeKeys,
            driftedKeys,
            blockedKeys,
            effectiveByKey,
          };
          dsCache.set(dsId, res);
          return res;
        } catch (error) {
          if (error instanceof NotFoundException) {
            const res: DsCheckState = { ok: false, reason: 'data_source_deleted' };
            dsCache.set(dsId, res);
            return res;
          }
          throw error;
        }
      }

      const dsRows = (await this.db.query(
        `SELECT status, egress_policy FROM abi_data_source WHERE id = $1 LIMIT 1`,
        [dsId],
      )) as Array<{ status: string; egress_policy: DataSourceEgressPolicy }>;
      const ds = dsRows[0];
      if (!ds) {
        const res: DsCheckState = { ok: false, reason: 'data_source_deleted' };
        dsCache.set(dsId, res);
        return res;
      }
      if (ds.status !== 'active') {
        const res: DsCheckState = {
          ok: false,
          reason: 'data_source_inactive',
          livePolicy: ds.egress_policy,
        };
        dsCache.set(dsId, res);
        return res;
      }
      const res: DsCheckState = {
        ok: true,
        egressPolicy: ds.egress_policy,
        activeKeys: new Set(),
        driftedKeys: new Set(),
        blockedKeys: new Set(),
        effectiveByKey: new Map(),
      };
      dsCache.set(dsId, res);
      return res;
    };

    const sanitized: CompletedQaPair[] = [];
    for (const pair of pairs) {
      const associated = byTaskId.get(pair.taskId);
      if (!associated || associated.length === 0) {
        sanitized.push(pair);
        continue;
      }

      let redactReason: HistoryRedactionReason | null = null;
      let redactPolicy: DataSourceEgressPolicy | undefined;

      for (const row of associated) {
        if (!row.data_source_id) {
          redactReason = 'data_source_deleted';
          break;
        }
        const dsState = await checkDataSource(row.data_source_id);
        if (!dsState.ok) {
          redactReason = dsState.reason;
          redactPolicy = dsState.livePolicy;
          break;
        }

        const refs = Array.isArray(row.referenced_columns) ? row.referenced_columns : [];
        if (this.dataSourceSchema) {
          for (const ref of refs) {
            const key = scopeRefKey(ref);
            if (dsState.driftedKeys.has(key)) {
              redactReason = 'scope_drifted';
              break;
            }
            if (!dsState.activeKeys.has(key)) {
              redactReason = 'unapproved_column';
              break;
            }
          }
          if (redactReason) break;
        }

        const sentValuesToModel =
          row.egress_decision === 'aggregate_allowed' ||
          row.egress_decision === 'detail_allowed';
        if (sentValuesToModel) {
          if (dsState.egressPolicy === 'metadata_only') {
            redactReason = 'egress_tightened';
            redactPolicy = dsState.egressPolicy;
            break;
          }
          if (
            dsState.egressPolicy === 'controlled_aggregate' &&
            row.egress_decision === 'detail_allowed'
          ) {
            redactReason = 'egress_tightened';
            redactPolicy = dsState.egressPolicy;
            break;
          }
          if (
            this.dataSourceSchema &&
            refs.some((ref) => dsState.blockedKeys.has(scopeRefKey(ref)))
          ) {
            redactReason = 'egress_tightened';
            redactPolicy = dsState.egressPolicy;
            break;
          }
          if (this.dataSourceSchema) {
            const appliedMap = row.egress_modes_applied;
            const maskedTightened = refs.some((ref) => {
              const key = scopeRefKey(ref);
              const live = dsState.effectiveByKey.get(key);
              if (!live || live.effectiveMode !== 'masked') {
                return false;
              }
              const prev = appliedMap?.[key];
              // Conservative fail-closed: redact when legacy row has no snapshot,
              // column was tightened to masked, or masking rule changed.
              if (!prev || prev.effectiveMode !== 'masked') {
                return true;
              }
              return (prev.maskingRule ?? 'partial_mask') !== (live.maskingRule ?? 'partial_mask');
            });
            if (maskedTightened) {
              redactReason = 'egress_tightened';
              redactPolicy = dsState.egressPolicy;
              break;
            }
          }
        }
      }

      if (redactReason) {
        sanitized.push({
          ...pair,
          assistantContent: buildHistoryPolicyPlaceholder(redactReason, redactPolicy),
        });
      } else {
        sanitized.push(pair);
      }
    }

    return sanitized;
  }

  private async resolveEffectivePermissions(userId: string) {
    return this.authorization.getEffectivePermissions(userId);
  }

  private async resolveOwnerUsername(userId: string): Promise<string> {
    const rows = (await this.db.query(
      `SELECT username FROM abi_user WHERE id = $1 LIMIT 1`,
      [userId],
    )) as Array<{ username?: string }>;
    return rows[0]?.username ?? userId;
  }

  private async loadCompliantHistoryPairs(task: TaskSnapshotRow): Promise<CompletedQaPair[]> {
    const excludeTaskId =
      task.input_snapshot.action === 'regenerate' || task.input_snapshot.action === 'continue'
        ? task.input_snapshot.relatedTaskId ?? null
        : null;
    const contextStartTaskId = task.input_snapshot.contextStartTaskId ?? null;
    const contextStartAt = task.input_snapshot.contextStartAt ?? null;

    const rows = (await this.db.query(
      `SELECT
         t.id AS task_id,
         u.content AS user_content,
         a.content AS assistant_content
       FROM abi_agent_task t
       INNER JOIN abi_agent_message u
         ON u.task_id = t.id AND u.role = 'user' AND u.status = 'completed'
       INNER JOIN abi_agent_message a
         ON a.task_id = t.id AND a.role = 'assistant' AND a.status = 'completed'
       WHERE t.conversation_id = $1
         AND t.owner_user_id = $2
         AND t.id <> $3
         AND t.status = 'succeeded'
         AND t.termination_category = 'normal'
         AND ($4::uuid IS NULL OR t.id <> $4::uuid)
         AND (
           $5::timestamptz IS NULL
           OR $6::uuid IS NULL
           OR (t.accepted_at, t.id) >= ($5::timestamptz, $6::uuid)
         )
       ORDER BY t.accepted_at DESC, t.id DESC
       LIMIT $7`,
      [
        task.conversation_id,
        task.owner_user_id,
        task.id,
        excludeTaskId,
        contextStartAt,
        contextStartTaskId,
        MAX_CONTEXT_QA_PAIRS,
      ],
    )) as Array<{ task_id: string; user_content: string; assistant_content: string }>;

    const pairs: CompletedQaPair[] = Array.isArray(rows)
      ? [...rows].reverse().map((row) => ({
          taskId: row.task_id,
          userContent: row.user_content,
          assistantContent: row.assistant_content,
        }))
      : [];

    // Explicit `continue` may include ONLY the explicitly referenced non-security partial answer
    // that passes ownership, conversation, status, and context-epoch checks (ADR 0004 Q28/Q54).
    if (task.input_snapshot.action === 'continue' && task.input_snapshot.relatedTaskId) {
      const contRows = (await this.db.query(
        `SELECT
           t.id AS task_id,
           u.content AS user_content,
           a.content AS assistant_content
         FROM abi_agent_task t
         INNER JOIN abi_agent_message u
           ON u.task_id = t.id AND u.role = 'user' AND u.status = 'completed'
         INNER JOIN abi_agent_message a
           ON a.task_id = t.id AND a.role = 'assistant' AND a.status = 'partial'
         WHERE t.id = $1
           AND t.conversation_id = $2
           AND t.owner_user_id = $3
           AND t.status IN ('interrupted', 'cancelled', 'failed')
           AND (t.termination_category IS NULL OR t.termination_category <> 'security')
           AND length(a.content) > 0
           AND (
             $4::timestamptz IS NULL
             OR $5::uuid IS NULL
             OR (t.accepted_at, t.id) >= ($4::timestamptz, $5::uuid)
           )
         LIMIT 1`,
        [
          task.input_snapshot.relatedTaskId,
          task.conversation_id,
          task.owner_user_id,
          contextStartAt,
          contextStartTaskId,
        ],
      )) as Array<{ task_id: string; user_content: string; assistant_content: string }>;

      const cont = contRows[0];
      if (cont) {
        pairs.push({
          taskId: cont.task_id,
          userContent: cont.user_content,
          assistantContent: cont.assistant_content,
        });
      }
    }

    return this.revalidateExplorationHistoryPairs(task.owner_user_id, pairs);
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
    // 0. If this process lost the execution advisory lock, stop immediately and do not issue outbound calls.
    if (this.executionLock && !this.executionLock.isLockHeld()) {
      return {
        ok: false,
        failure: {
          code: 'LOCK_LOST',
          messageKey: 'task.interrupted',
          terminationCategory: 'restart',
          nextStatus: 'interrupted',
        },
      };
    }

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
    const minNextSeq = this.streams?.getNextMinSeq(input.taskId) ?? 1;
    const payload = {
      taskId: input.taskId,
      attempt: input.nextAttemptNumber,
      reasonCode: input.reasonCode,
      delayMs: input.delayMs,
    };
    try {
      const seq = await this.db.runInTransaction(async (manager) => {
        const seqRows = unpackMutationRows<{ next_event_seq: number }>(
          await manager.query(
            `UPDATE abi_agent_task
             SET next_event_seq = GREATEST(next_event_seq, $3) + 1,
                 updated_at = $2
             WHERE id = $1
             RETURNING next_event_seq`,
            [input.taskId, nowIso, minNextSeq],
          ),
        );
        const allocatedSeq = Number(seqRows[0]?.next_event_seq ?? 1) - 1;
        await manager.query(
          `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
           VALUES ($1, $2, $3, 'model.retrying', $4::jsonb, $5)`,
          [input.conversationId, input.taskId, allocatedSeq, JSON.stringify(payload), nowIso],
        );
        return allocatedSeq;
      });
      this.streams?.publishPersistedEvent({
        conversationId: input.conversationId,
        taskId: input.taskId,
        seq,
        eventType: 'model.retrying',
        payload,
        at: nowIso,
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
    const rows = unpackMutationRows<{ model_calls_used: number }>(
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

  private async reserveToolCallBudget(
    taskId: string,
    executionId: string,
    maxToolCalls: number,
  ): Promise<number | null> {
    const rows = unpackMutationRows<{ tool_calls_used: number }>(
      await this.db.query(
        `UPDATE abi_agent_task
         SET tool_calls_used = tool_calls_used + 1,
             updated_at = $4
         WHERE id = $1
           AND execution_id = $2
           AND status = 'running'
           AND tool_calls_used < $3
         RETURNING tool_calls_used`,
        [taskId, executionId, maxToolCalls, this.clock.now().toISOString()],
      ),
    );
    const used = rows[0]?.tool_calls_used;
    return typeof used === 'number' ? used : null;
  }

  private async recordPersistedTaskEvent(
    conversationId: string,
    taskId: string,
    eventType:
      | 'exploration.query_executed'
      | 'exploration.presentation_ready'
      | 'exploration.clarification_requested',
    payload:
      | ExplorationQueryExecutedPayload
      | ExplorationPresentationReadyPayload
      | ExplorationClarificationRequestedPayload,
  ): Promise<void> {
    const nowIso = this.clock.now().toISOString();
    const minNextSeq = this.streams?.getNextMinSeq(taskId) ?? 1;
    const seq = await this.db.runInTransaction(async (manager) => {
      const seqRows = unpackMutationRows<{ next_event_seq: number }>(
        await manager.query(
          `UPDATE abi_agent_task
           SET next_event_seq = GREATEST(next_event_seq, $3) + 1,
               updated_at = $2
           WHERE id = $1
           RETURNING next_event_seq`,
          [taskId, nowIso, minNextSeq],
        ),
      );
      const allocatedSeq = Number(seqRows[0]?.next_event_seq ?? 2) - 1;
      await manager.query(
        `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [conversationId, taskId, allocatedSeq, eventType, JSON.stringify(payload), nowIso],
      );
      return allocatedSeq;
    });

    this.streams?.publishPersistedEvent({
      conversationId,
      taskId,
      seq,
      eventType,
      payload: { ...payload },
      at: nowIso,
    });
  }

  private async recordToolEvent(
    conversationId: string,
    taskId: string,
    event: SanitizedToolEvent,
  ): Promise<void> {
    const nowIso = this.clock.now().toISOString();
    const minNextSeq = this.streams?.getNextMinSeq(taskId) ?? 1;
    const seq = await this.db.runInTransaction(async (manager) => {
      const seqRows = unpackMutationRows<{ next_event_seq: number }>(
        await manager.query(
          `UPDATE abi_agent_task
           SET next_event_seq = GREATEST(next_event_seq, $3) + 1,
               updated_at = $2
           WHERE id = $1
           RETURNING next_event_seq`,
          [taskId, nowIso, minNextSeq],
        ),
      );
      const allocatedSeq = Number(seqRows[0]?.next_event_seq ?? 2) - 1;
      await manager.query(
        `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [conversationId, taskId, allocatedSeq, event.eventType, JSON.stringify(event.payload), nowIso],
      );
      return allocatedSeq;
    });
    this.streams?.syncLastSeq(taskId, conversationId, seq);
  }

  private async finalizeTask(input: {
    readonly taskId: string;
    readonly conversationId: string;
    readonly executionId: string;
    readonly assistantMessageId: string;
    readonly nextStatus: 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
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
    // Old execution identity must not write new results after losing the advisory lock.
    if (this.executionLock && this.executionLock.isLockLost()) {
      return null;
    }

    const nowIso = this.clock.now().toISOString();
    const eventType =
      input.nextStatus === 'succeeded'
        ? 'task.succeeded'
        : input.nextStatus === 'cancelled'
          ? 'task.cancelled'
          : input.nextStatus === 'interrupted'
            ? 'task.interrupted'
            : 'task.failed';
    const minNextSeq = this.streams?.getNextMinSeq(input.taskId) ?? 1;

    const committed = await this.db.runInTransaction(async (manager) => {
      const updated = unpackMutationRows<{ next_event_seq: number; status: TaskStatus }>(
        await manager.query(
          `UPDATE abi_agent_task
           SET status = $3,
               reason_code = $4,
               termination_category = $5,
               last_error_code = $6,
               last_error_message_key = $7,
               finished_at = $8,
               next_event_seq = GREATEST(next_event_seq, $9) + 1,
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
            minNextSeq,
          ],
        ),
      );

      const row = updated[0];
      if (!row) {
        return null;
      }

      const eventSeq = Number(row.next_event_seq) - 1;
      const safeContent = input.assistantStatus === 'hidden' ? '' : input.assistantContent;
      const terminalPayload = {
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
      };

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
          JSON.stringify(terminalPayload),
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
      return { status: row.status, eventSeq, terminalPayload };
    });

    if (!committed) {
      return null;
    }

    if (input.terminationCategory === 'security') {
      this.streams?.terminateTaskForSecurity(input.taskId, input.conversationId);
    } else {
      this.streams?.publishPersistedEvent({
        conversationId: input.conversationId,
        taskId: input.taskId,
        seq: committed.eventSeq,
        eventType,
        payload: committed.terminalPayload,
        at: nowIso,
      });
    }

    return committed.status;
  }
}

function sanitizeAssistantMessage(message: AssistantMessage): AssistantMessage {
  return {
    ...message,
    content: Array.isArray(message.content)
      ? message.content.filter((part) => part && (part.type === 'text' || part.type === 'toolCall'))
      : [],
  };
}
