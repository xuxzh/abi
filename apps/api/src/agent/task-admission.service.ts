import {
  DEFAULT_SYSTEM_SETTINGS,
  ExplorationConfirmedContextSchema,
  SystemSettingValueSchemas,
  TASK_CANCEL_GRACE_MS,
  TASK_RATE_LIMIT_SCOPE,
  canTransitionTaskStatus,
  isSameModelRecipient,
  isTerminalTaskStatus,
  type CancelTaskResponse,
  type DataSourceScope,
  type DataSourceScopeMode,
  type ExplorationClarificationOption,
  type ExplorationConfirmedContext,
  type ModelCurrency,
  type ModelProviderProtocol,
  type SealRequestResponse,
  type SubmitTaskRequest,
  type SubmitTaskResponse,
  type TaskAction,
  type TaskReceipt,
  type TaskStatus,
  type TaskTerminationCategory,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { unpackMutationRows } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { AuthorizationService, type AuthContext } from '../identity/index.js';
import { getNaturalMinuteWindow } from '../models/model-probe-rate-limiter.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ExecutionLockService } from './execution-lock.service.js';
import { SkillCatalogService } from './skill-catalog.service.js';
import { TaskEventStreamService } from './task-event-stream.service.js';
import {
  computeTaskRequestFingerprint,
  doesTaskRequestMatchStoredFingerprint,
} from './task-fingerprint.js';

/** Transaction-scoped PG advisory lock key ('ABI3') serializing user/global active-task checks. */
const TASK_ADMISSION_CONCURRENCY_LOCK_KEY = 0x41424933;

export const TASK_DISPATCHER = Symbol('TASK_DISPATCHER');

export interface TaskDispatcher {
  dispatch(taskId: string): void | Promise<void>;
}

export interface TaskAborter {
  abortTask(taskId: string): boolean;
}

interface ConversationLockRow {
  id: string;
  owner_user_id: string;
  status: 'active' | 'archived';
  context_start_task_id: string | null;
  context_start_at: Date | string | null;
  active_data_source_mode?: DataSourceScopeMode | null;
  active_data_source_id?: string | null;
  confirmed_context?: unknown;
}

interface OpenClarificationRow {
  id: string;
  conversation_id: string;
  owner_user_id: string;
  question: string;
  options: ExplorationClarificationOption[];
  allow_free_text: boolean;
  status: string;
}

interface LastTaskRow {
  id: string;
  model_id: string | null;
  provider_id: string | null;
  config_snapshot: {
    providerId?: string;
    providerName?: string;
    protocol?: ModelProviderProtocol;
    providerConfigVersion?: number;
  } | null;
}

interface RelatedTaskValidationRow {
  id: string;
  conversation_id: string;
  owner_user_id: string;
  status: TaskStatus;
  termination_category: TaskTerminationCategory | null;
  user_content: string | null;
  assistant_status: string | null;
}

interface TaskRow {
  id: string;
  conversation_id: string;
  owner_user_id: string;
  client_request_id: string;
  request_fingerprint_version: number;
  request_fingerprint: string;
  action: TaskAction;
  status: TaskStatus;
  reason_code: string | null;
  termination_category: TaskTerminationCategory | null;
  execution_id: string | null;
  next_event_seq: number;
  accepted_at: Date | string;
}

interface AuthorizedModelRow {
  id: string;
  provider_id: string;
  provider_name: string;
  provider_protocol: ModelProviderProtocol;
  provider_config_version: number;
  model_config_version: number;
  upstream_model_id: string;
  display_name: string;
  context_window_tokens: number;
  max_output_tokens: number;
  currency: ModelCurrency;
  input_price_per_million: string | null;
  output_price_per_million: string | null;
  cache_read_price_per_million: string | null;
  cache_write_price_per_million: string | null;
}

export interface ClaimedTask {
  readonly taskId: string;
  readonly conversationId: string;
  readonly ownerUserId: string;
  readonly clientRequestId: string;
  readonly executionId: string;
  readonly status: TaskStatus;
}

export interface TransitionTaskInput {
  readonly taskId: string;
  readonly executionId: string;
  readonly expectedStatus: TaskStatus;
  readonly nextStatus: TaskStatus;
  readonly reasonCode?: string | null;
  readonly terminationCategory?: TaskTerminationCategory | null;
  readonly eventType?: string;
  readonly eventPayload?: Record<string, unknown>;
}

class CrossUserDeniedError extends Error {
  constructor(
    readonly conversationId: string,
    readonly attemptedAction: 'task.submit' | 'receipt.read' | 'request.seal' | 'task.cancel',
  ) {
    super('Cross-user conversation access denied');
  }
}

class AdmissionLimitDeniedError extends Error {
  constructor(
    readonly conversationId: string,
    readonly reasonCode: string,
    readonly httpException: HttpException,
  ) {
    super(`Task admission denied: ${reasonCode}`);
  }
}

interface ResolvedExecutionBudgets {
  readonly maxActiveTasksPerUser: number;
  readonly maxActiveTasksGlobal: number;
  readonly taskRateLimitPerUserPerMinute: number;
  readonly maxModelCallsPerTask: number;
  readonly maxModelRetriesPerStep: number;
  readonly maxToolCallsPerTask: number;
  readonly maxInputBytes: number;
  readonly maxOutputTokens: number;
  readonly taskTimeoutMs: number;
  readonly modelRequestTimeoutMs: number;
  readonly upstreamIdleTimeoutMs: number;
  readonly cancelGraceMs: number;
}

const BUDGET_SETTING_KEYS = [
  'agent.maxActiveTasksPerUser',
  'agent.maxActiveTasksGlobal',
  'agent.taskRateLimitPerUserPerMinute',
  'agent.maxModelCallsPerTask',
  'agent.maxModelRetriesPerStep',
  'agent.maxToolCallsPerTask',
  'agent.maxInputBytes',
  'agent.maxOutputTokens',
  'agent.taskTimeoutMs',
  'agent.modelRequestTimeoutMs',
  'agent.upstreamIdleTimeoutMs',
  'agent.cancelGraceMs',
] as const;

async function loadExecutionBudgets(manager: EntityManager): Promise<ResolvedExecutionBudgets> {
  const rows = (await manager.query(
    `SELECT key, value
     FROM abi_system_setting
     WHERE key = ANY($1::text[])`,
    [BUDGET_SETTING_KEYS],
  )) as Array<{ key: string; value: unknown }>;

  const map = new Map<string, unknown>();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      map.set(row.key, row.value);
    }
  }

  const pick = <K extends (typeof BUDGET_SETTING_KEYS)[number]>(key: K): number => {
    const parsed = SystemSettingValueSchemas[key].safeParse(map.get(key));
    return parsed.success ? parsed.data : DEFAULT_SYSTEM_SETTINGS[key];
  };

  return {
    maxActiveTasksPerUser: pick('agent.maxActiveTasksPerUser'),
    maxActiveTasksGlobal: pick('agent.maxActiveTasksGlobal'),
    taskRateLimitPerUserPerMinute: pick('agent.taskRateLimitPerUserPerMinute'),
    maxModelCallsPerTask: pick('agent.maxModelCallsPerTask'),
    maxModelRetriesPerStep: pick('agent.maxModelRetriesPerStep'),
    maxToolCallsPerTask: pick('agent.maxToolCallsPerTask'),
    maxInputBytes: pick('agent.maxInputBytes'),
    maxOutputTokens: pick('agent.maxOutputTokens'),
    taskTimeoutMs: pick('agent.taskTimeoutMs'),
    modelRequestTimeoutMs: pick('agent.modelRequestTimeoutMs'),
    upstreamIdleTimeoutMs: pick('agent.upstreamIdleTimeoutMs'),
    cancelGraceMs: pick('agent.cancelGraceMs'),
  };
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toTaskReceipt(row: TaskRow): TaskReceipt {
  return {
    conversationId: row.conversation_id,
    clientRequestId: row.client_request_id,
    taskId: row.id,
    acceptedAt: toIsoString(row.accepted_at),
    status: row.status,
    action: row.action,
    reasonCode: row.reason_code,
  };
}

interface TaskCancelRow extends TaskRow {
  cancelling_at: Date | string | null;
  finished_at: Date | string | null;
}

@Injectable()
export class TaskAdmissionService implements OnModuleDestroy {
  private readonly logger = new Logger(TaskAdmissionService.name);
  private readonly cancelGraceTimers = new Map<string, NodeJS.Timeout>();
  private aborter?: TaskAborter;
  private cancelGraceMs = TASK_CANCEL_GRACE_MS;

  onModuleDestroy(): void {
    for (const timer of this.cancelGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.cancelGraceTimers.clear();
  }

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AuthorizationService) private readonly authorization: AuthorizationService,
    @Optional() @Inject(TASK_DISPATCHER) private dispatcher?: TaskDispatcher,
    @Optional() @Inject(ExecutionLockService) private readonly executionLock?: ExecutionLockService,
    @Optional() @Inject(SkillCatalogService) private readonly skillCatalog?: SkillCatalogService,
    @Optional()
    @Inject(TaskEventStreamService)
    private readonly streams?: TaskEventStreamService,
  ) {}

  setDispatcherIfUnset(dispatcher: TaskDispatcher): void {
    if (!this.dispatcher) {
      this.dispatcher = dispatcher;
    }
  }

  setAborterIfUnset(aborter: TaskAborter): void {
    if (!this.aborter) {
      this.aborter = aborter;
    }
  }

  setCancelGraceMsForTesting(ms: number): void {
    this.cancelGraceMs = Math.max(20, ms);
  }

  clearCancelGraceTimer(taskId: string): void {
    const timer = this.cancelGraceTimers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.cancelGraceTimers.delete(taskId);
    }
  }

  async submitTask(
    auth: AuthContext,
    conversationId: string,
    input: SubmitTaskRequest,
    meta: MutationAuditMeta,
  ): Promise<SubmitTaskResponse> {
    if (this.executionLock && !this.executionLock.isAccepting()) {
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey: 'task.processUnavailable',
      });
    }

    const fingerprint = computeTaskRequestFingerprint(input);
    const now = this.clock.now();

    let result: SubmitTaskResponse;
    try {
      result = await this.db.runInTransaction(async (manager) => {
        // 1. Lock the conversation row first (fixed lock order prevents deadlocks).
        const convRows = (await manager.query(
          `SELECT
             id,
             owner_user_id,
             status,
             context_start_task_id,
             context_start_at,
             active_data_source_mode,
             active_data_source_id,
             confirmed_context
           FROM abi_agent_conversation
           WHERE id = $1
           FOR UPDATE`,
          [conversationId],
        )) as ConversationLockRow[];

        const conv = convRows[0];
        if (!conv) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'conversation.notFound',
          });
        }
        if (conv.owner_user_id !== auth.userId) {
          throw new CrossUserDeniedError(conversationId, 'task.submit');
        }

        // 2. Check idempotency key BEFORE conversation status, model eligibility, or budgets.
        const existingRows = (await manager.query(
          `SELECT
             id,
             conversation_id,
             owner_user_id,
             client_request_id,
             request_fingerprint_version,
             request_fingerprint,
             action,
             status,
             reason_code,
             termination_category,
             execution_id,
             next_event_seq,
             accepted_at
           FROM abi_agent_task
           WHERE conversation_id = $1 AND client_request_id = $2
           LIMIT 1`,
          [conversationId, input.clientRequestId],
        )) as TaskRow[];

        const existing = existingRows[0];
        if (existing) {
          if (
            !doesTaskRequestMatchStoredFingerprint(
              input,
              existing.request_fingerprint_version,
              existing.request_fingerprint,
            )
          ) {
            throw new ConflictException({
              errorCode: 'CONFLICT',
              messageKey: 'task.requestFingerprintMismatch',
            });
          }
          return {
            receipt: toTaskReceipt(existing),
            replayed: true,
          };
        }

        // 2b. Reject atomically sealed request IDs before checking archived status, model eligibility, or budgets.
        const sealedRows = (await manager.query(
          `SELECT sealed_at
           FROM abi_agent_request_seal
           WHERE conversation_id = $1 AND client_request_id = $2
           LIMIT 1`,
          [conversationId, input.clientRequestId],
        )) as Array<{ sealed_at: Date | string }>;

        if (sealedRows[0]) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'task.requestSealed',
          });
        }

        // 3. New request checks only: conversation must be active, related task must be valid, model must be authorized & ready.
        if (conv.status !== 'active') {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'task.conversationArchived',
          });
        }

        // Resolve effective dataSourceScope: explicit input overrides persisted conversation scope.
        const effectiveDataSourceScope: DataSourceScope = input.dataSourceScope
          ? input.dataSourceScope
          : conv.active_data_source_mode === 'authorized_all'
            ? { mode: 'authorized_all' }
            : conv.active_data_source_mode === 'single' && conv.active_data_source_id
              ? { mode: 'single', dataSourceId: conv.active_data_source_id }
              : { mode: 'none' };

        // Live authorization & active-status check on every submit when exploration is active.
        if (effectiveDataSourceScope.mode !== 'none') {
          const hasExplorePerm = await this.authorization.hasPermissions(
            auth.userId,
            ['chat.use', 'data_source.use'],
            manager,
          );
          if (!hasExplorePerm) {
            throw new ForbiddenException({
              errorCode: 'FORBIDDEN',
              messageKey: 'task.dataSourceAccessDenied',
            });
          }
          if (effectiveDataSourceScope.mode === 'single') {
            const hasGrant = await this.authorization.hasResourceAccess(
              {
                userId: auth.userId,
                requiredPermission: 'data_source.use',
                resourceKind: 'data_source',
                resourceId: effectiveDataSourceScope.dataSourceId,
                action: 'use',
              },
              manager,
            );
            if (!hasGrant) {
              throw new ForbiddenException({
                errorCode: 'FORBIDDEN',
                messageKey: 'task.dataSourceAccessDenied',
              });
            }
            const dsRows = (await manager.query(
              `SELECT status FROM abi_data_source WHERE id = $1 LIMIT 1`,
              [effectiveDataSourceScope.dataSourceId],
            )) as Array<{ status: string }>;
            if (!dsRows[0] || dsRows[0].status !== 'active') {
              throw new ConflictException({
                errorCode: 'CONFLICT',
                messageKey: 'task.dataSourceInactive',
              });
            }
          }
        }

        // Validate optional clarification response against an open clarification in this conversation.
        let validatedClarification: {
          readonly id: string;
          readonly responsePayload: {
            readonly selectedOptionIds?: string[];
            readonly freeText?: string;
          };
          readonly summary: string;
        } | null = null;

        if (input.clarificationResponse) {
          const clarResp = input.clarificationResponse;
          const clarRows = (await manager.query(
            `SELECT id, conversation_id, owner_user_id, question, options, allow_free_text, status
             FROM abi_exploration_clarification
             WHERE id = $1 AND conversation_id = $2
             FOR UPDATE`,
            [clarResp.clarificationId, conversationId],
          )) as OpenClarificationRow[];

          const clar = clarRows[0];
          if (!clar || clar.owner_user_id !== auth.userId) {
            throw new NotFoundException({
              errorCode: 'NOT_FOUND',
              messageKey: 'exploration.clarificationNotFound',
            });
          }
          if (clar.status !== 'open') {
            throw new ConflictException({
              errorCode: 'CONFLICT',
              messageKey: 'exploration.clarificationNotOpen',
            });
          }

          const options = Array.isArray(clar.options) ? clar.options : [];
          const optionMap = new Map(options.map((o) => [o.id, o]));
          const selectedIds = clarResp.selectedOptionIds ?? [];
          const selectedLabels: string[] = [];
          for (const optId of selectedIds) {
            const matched = optionMap.get(optId);
            if (!matched) {
              throw new BadRequestException({
                errorCode: 'VALIDATION_ERROR',
                messageKey: 'exploration.clarificationOptionInvalid',
              });
            }
            selectedLabels.push(matched.label);
          }

          const freeText = clarResp.freeText?.trim() ?? '';
          if (freeText.length > 0 && !clar.allow_free_text) {
            throw new BadRequestException({
              errorCode: 'VALIDATION_ERROR',
              messageKey: 'exploration.clarificationFreeTextForbidden',
            });
          }

          const summaryParts: string[] = [];
          if (selectedLabels.length > 0) {
            summaryParts.push(selectedLabels.join(', '));
          }
          if (freeText.length > 0) {
            summaryParts.push(freeText);
          }
          const summary = `${clar.question.slice(0, 120)} -> ${summaryParts.join(' | ')}`.slice(
            0,
            500,
          );

          validatedClarification = {
            id: clar.id,
            responsePayload: {
              ...(selectedIds.length > 0 ? { selectedOptionIds: selectedIds } : {}),
              ...(freeText.length > 0 ? { freeText } : {}),
            },
            summary,
          };
        }

        // Compute next confirmed_context (never stores raw business rows).
        // Provider switch with current_turn_only clears prior confirmed_context atomically.
        const existingContextParsed =
          input.historyMode === 'current_turn_only'
            ? null
            : ExplorationConfirmedContextSchema.safeParse(conv.confirmed_context);
        let nextConfirmedContext: ExplorationConfirmedContext =
          existingContextParsed && existingContextParsed.success
            ? { ...existingContextParsed.data }
            : {};

        if (validatedClarification) {
          const prevList = nextConfirmedContext.confirmedClarifications ?? [];
          const appended = [
            ...prevList,
            {
              clarificationId: validatedClarification.id,
              summary: validatedClarification.summary,
              confirmedAt: now.toISOString(),
            },
          ].slice(-20);
          nextConfirmedContext = {
            ...nextConfirmedContext,
            confirmedClarifications: appended,
          };
        }

        const effectiveAction: TaskAction = input.action ?? 'send';
        let relatedUserContent: string | null = null;

        if (effectiveAction === 'send' && input.relatedTaskId) {
          throw new BadRequestException({
            errorCode: 'VALIDATION_ERROR',
            messageKey: 'task.relatedTaskUnexpected',
          });
        }

        if (effectiveAction === 'regenerate' || effectiveAction === 'continue') {
          if (!input.relatedTaskId) {
            throw new BadRequestException({
              errorCode: 'VALIDATION_ERROR',
              messageKey: 'task.relatedTaskRequired',
            });
          }

          const relatedRows = (await manager.query(
            `SELECT
               t.id,
               t.conversation_id,
               t.owner_user_id,
               t.status,
               t.termination_category,
               u.content AS user_content,
               a.status AS assistant_status
             FROM abi_agent_task t
             LEFT JOIN abi_agent_message u ON u.task_id = t.id AND u.role = 'user'
             LEFT JOIN abi_agent_message a ON a.task_id = t.id AND a.role = 'assistant'
             WHERE t.id = $1
             LIMIT 1`,
            [input.relatedTaskId],
          )) as RelatedTaskValidationRow[];

          const related = relatedRows[0];
          if (!related) {
            throw new NotFoundException({
              errorCode: 'NOT_FOUND',
              messageKey: 'task.relatedTaskNotFound',
            });
          }
          if (related.owner_user_id !== auth.userId) {
            throw new CrossUserDeniedError(conversationId, 'task.submit');
          }
          if (related.conversation_id !== conversationId) {
            throw new ConflictException({
              errorCode: 'CONFLICT',
              messageKey: 'task.relatedTaskCrossConversation',
            });
          }
          if (!isTerminalTaskStatus(related.status)) {
            throw new ConflictException({
              errorCode: 'CONFLICT',
              messageKey: 'task.relatedTaskNotTerminal',
            });
          }

          if (effectiveAction === 'regenerate') {
            if (typeof related.user_content !== 'string' || related.user_content.trim().length === 0) {
              throw new ConflictException({
                errorCode: 'CONFLICT',
                messageKey: 'task.relatedUserMessageMissing',
              });
            }
            relatedUserContent = related.user_content;
          } else {
            if (
              related.termination_category === 'security' ||
              related.assistant_status === 'hidden'
            ) {
              throw new ConflictException({
                errorCode: 'CONFLICT',
                messageKey: 'task.continueForbiddenSecurity',
              });
            }
            if (related.status === 'succeeded') {
              throw new ConflictException({
                errorCode: 'CONFLICT',
                messageKey: 'task.relatedTaskNotContinuable',
              });
            }
          }
        }

        const lastTaskRows = (await manager.query(
          `SELECT id, model_id, provider_id, config_snapshot
           FROM abi_agent_task
           WHERE conversation_id = $1
           ORDER BY accepted_at DESC, id DESC
           LIMIT 1`,
          [conversationId],
        )) as LastTaskRow[];
        const lastTask = lastTaskRows[0] ?? null;

        const resolvedModel = await this.resolveAuthorizedModel(
          manager,
          auth.userId,
          input.modelId,
          lastTask?.model_id ?? null,
        );

        const budgets = await loadExecutionBudgets(manager);
        const inputBytes = Buffer.byteLength(input.content, 'utf8');
        if (inputBytes > budgets.maxInputBytes) {
          throw new AdmissionLimitDeniedError(
            conversationId,
            'INPUT_BYTES_EXCEEDED',
            new BadRequestException({
              errorCode: 'VALIDATION_ERROR',
              messageKey: 'task.inputTooLarge',
            }),
          );
        }

        const resolvedSkill = this.skillCatalog
          ? this.skillCatalog.resolveSkillForAdmission({
              content: input.content,
              explicitSkillId: input.skillId,
            })
          : { pinned: null, effectiveContent: input.content };

        const resolvedRecipient = {
          providerId: resolvedModel.provider_id,
          protocol: resolvedModel.provider_protocol,
          providerConfigVersion: Number(resolvedModel.provider_config_version),
        };

        if (
          input.confirmedRecipient &&
          !isSameModelRecipient(input.confirmedRecipient, resolvedRecipient)
        ) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'task.recipientChanged',
          });
        }

        const lastCfg = lastTask?.config_snapshot;
        if (
          lastCfg?.providerId &&
          lastCfg.protocol &&
          typeof lastCfg.providerConfigVersion === 'number'
        ) {
          const lastRecipient = {
            providerId: lastCfg.providerId,
            protocol: lastCfg.protocol,
            providerConfigVersion: Number(lastCfg.providerConfigVersion),
          };
          if (!isSameModelRecipient(lastRecipient, resolvedRecipient)) {
            const hasHistoryChoice =
              input.historyMode === 'include_history' ||
              input.historyMode === 'current_turn_only';
            if (!input.confirmedRecipient || !hasHistoryChoice) {
              throw new ConflictException({
                errorCode: 'CONFLICT',
                messageKey: 'task.crossProviderConfirmationRequired',
              });
            }
          }
        }

        // 4. Serialize cross-conversation active-task quota checks with a transaction-scoped advisory lock.
        await manager.query('SELECT pg_advisory_xact_lock($1)', [
          TASK_ADMISSION_CONCURRENCY_LOCK_KEY,
        ]);

        const convActiveRows = (await manager.query(
          `SELECT 1 AS active
           FROM abi_agent_task
           WHERE conversation_id = $1
             AND status IN ('accepted', 'running', 'cancelling')
           LIMIT 1`,
          [conversationId],
        )) as Array<{ active: number }>;

        if (convActiveRows.length > 0) {
          throw new ConflictException({
            errorCode: 'TASK_ALREADY_ACTIVE',
            messageKey: 'task.alreadyActive',
          });
        }

        const userActiveRows = (await manager.query(
          `SELECT COUNT(*)::int AS cnt
           FROM abi_agent_task
           WHERE owner_user_id = $1
             AND status IN ('accepted', 'running', 'cancelling')`,
          [auth.userId],
        )) as Array<{ cnt: number }>;

        if (Number(userActiveRows[0]?.cnt ?? 0) >= budgets.maxActiveTasksPerUser) {
          throw new AdmissionLimitDeniedError(
            conversationId,
            'USER_CONCURRENCY_LIMITED',
            new HttpException(
              {
                errorCode: 'RATE_LIMITED',
                messageKey: 'task.userConcurrencyLimited',
                retryAfterSeconds: 5,
              },
              HttpStatus.TOO_MANY_REQUESTS,
            ),
          );
        }

        const globalActiveRows = (await manager.query(
          `SELECT COUNT(*)::int AS cnt
           FROM abi_agent_task
           WHERE status IN ('accepted', 'running', 'cancelling')`,
        )) as Array<{ cnt: number }>;

        if (Number(globalActiveRows[0]?.cnt ?? 0) >= budgets.maxActiveTasksGlobal) {
          throw new AdmissionLimitDeniedError(
            conversationId,
            'GLOBAL_CONCURRENCY_LIMITED',
            new HttpException(
              {
                errorCode: 'RATE_LIMITED',
                messageKey: 'task.globalConcurrencyLimited',
                retryAfterSeconds: 5,
              },
              HttpStatus.TOO_MANY_REQUESTS,
            ),
          );
        }

        // 5. Consume one rate-limit token atomically inside the same transaction.
        const { windowStart, retryAfterSeconds, expiresAt } = getNaturalMinuteWindow(now);
        const bucketRows = (await manager.query(
          `INSERT INTO abi_agent_rate_bucket (scope, subject_key, window_start, count, expires_at)
           VALUES ($1, $2, $3, 1, $4)
           ON CONFLICT (scope, subject_key, window_start) DO UPDATE
           SET count = abi_agent_rate_bucket.count + 1
           WHERE abi_agent_rate_bucket.count < $5
           RETURNING count`,
          [
            TASK_RATE_LIMIT_SCOPE,
            auth.userId,
            windowStart.toISOString(),
            expiresAt.toISOString(),
            budgets.taskRateLimitPerUserPerMinute,
          ],
        )) as Array<{ count: number }>;

        if (bucketRows.length === 0) {
          throw new AdmissionLimitDeniedError(
            conversationId,
            'USER_RATE_LIMITED',
            new HttpException(
              {
                errorCode: 'RATE_LIMITED',
                messageKey: 'task.rateLimited',
                retryAfterSeconds,
              },
              HttpStatus.TOO_MANY_REQUESTS,
            ),
          );
        }

        // 6. Freeze input & configuration snapshots and write task + user message + event atomically.
        const effectiveMaxOutputTokens = Math.min(
          resolvedModel.max_output_tokens,
          budgets.maxOutputTokens,
        );
        const effectiveRequestTimeoutMs = Math.min(
          budgets.modelRequestTimeoutMs,
          budgets.taskTimeoutMs,
        );
        const effectiveIdleTimeoutMs = Math.min(
          budgets.upstreamIdleTimeoutMs,
          effectiveRequestTimeoutMs,
        );

        const inputSnapshot = {
          action: effectiveAction,
          explicitAction: input.action ?? null,
          content: input.content,
          relatedUserContent,
          effectiveContent: resolvedSkill.effectiveContent,
          modelIdSpecified: Object.prototype.hasOwnProperty.call(input, 'modelId'),
          explicitModelId: input.modelId ?? null,
          skillIdSpecified: Object.prototype.hasOwnProperty.call(input, 'skillId'),
          explicitSkillId: input.skillId ?? null,
          historyMode: input.historyMode ?? null,
          confirmedRecipient: input.confirmedRecipient ?? null,
          relatedTaskId: input.relatedTaskId ?? null,
          contextStartTaskId: conv.context_start_task_id,
          contextStartAt: conv.context_start_at ? toIsoString(conv.context_start_at) : null,
          dataSourceScope: effectiveDataSourceScope,
          clarificationResponse: validatedClarification
            ? {
                clarificationId: validatedClarification.id,
                ...validatedClarification.responsePayload,
              }
            : null,
          confirmedContext: nextConfirmedContext,
        };

        const configSnapshot = {
          modelId: resolvedModel.id,
          providerId: resolvedModel.provider_id,
          providerName: resolvedModel.provider_name,
          protocol: resolvedModel.provider_protocol,
          upstreamModelId: resolvedModel.upstream_model_id,
          displayName: resolvedModel.display_name,
          providerConfigVersion: resolvedModel.provider_config_version,
          modelConfigVersion: resolvedModel.model_config_version,
          contextWindowTokens: resolvedModel.context_window_tokens,
          maxOutputTokens: effectiveMaxOutputTokens,
          currency: resolvedModel.currency,
          inputPricePerMillion: resolvedModel.input_price_per_million,
          outputPricePerMillion: resolvedModel.output_price_per_million,
          cacheReadPricePerMillion: resolvedModel.cache_read_price_per_million,
          cacheWritePricePerMillion: resolvedModel.cache_write_price_per_million,
          skill: resolvedSkill.pinned,
          budgets: {
            maxModelCalls: budgets.maxModelCallsPerTask,
            maxModelRetries: budgets.maxModelRetriesPerStep,
            maxToolCalls: budgets.maxToolCallsPerTask,
            maxInputBytes: budgets.maxInputBytes,
            maxOutputTokens: effectiveMaxOutputTokens,
            timeoutMs: budgets.taskTimeoutMs,
            modelRequestTimeoutMs: effectiveRequestTimeoutMs,
            upstreamIdleTimeoutMs: effectiveIdleTimeoutMs,
            cancelGraceMs: budgets.cancelGraceMs,
          },
          resolvedAt: now.toISOString(),
        };

        const insertedTasks = (await manager.query(
          `INSERT INTO abi_agent_task (
             conversation_id,
             owner_user_id,
             client_request_id,
             request_fingerprint_version,
             request_fingerprint,
             action,
             related_task_id,
             status,
             model_id,
             provider_id,
             skill_id,
             skill_version,
             input_snapshot,
             config_snapshot,
             next_event_seq,
             accepted_at,
             created_at,
             updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6, $7, 'accepted', $8, $9, $10, $11, $12::jsonb, $13::jsonb, 2, $14, $14, $14
           )
           RETURNING
             id,
             conversation_id,
             owner_user_id,
             client_request_id,
             request_fingerprint_version,
             request_fingerprint,
             action,
             status,
             reason_code,
             termination_category,
             execution_id,
             next_event_seq,
             accepted_at`,
          [
            conversationId,
            auth.userId,
            input.clientRequestId,
            fingerprint.version,
            fingerprint.hash,
            effectiveAction,
            input.relatedTaskId ?? null,
            resolvedModel.id,
            resolvedModel.provider_id,
            resolvedSkill.pinned?.id ?? null,
            resolvedSkill.pinned?.version ?? null,
            JSON.stringify(inputSnapshot),
            JSON.stringify(configSnapshot),
            now.toISOString(),
          ],
        )) as TaskRow[];

        const task = insertedTasks[0]!;

        const insertedMessages = (await manager.query(
          `INSERT INTO abi_agent_message (
             conversation_id,
             task_id,
             owner_user_id,
             role,
             status,
             content,
             covered_event_seq,
             created_at,
             updated_at
           )
           VALUES ($1, $2, $3, 'user', 'completed', $4, 1, $5, $5)
           RETURNING id`,
          [conversationId, task.id, auth.userId, input.content, now.toISOString()],
        )) as Array<{ id: string }>;

        const userMessageId = insertedMessages[0]!.id;

        await manager.query(
          `UPDATE abi_agent_task
           SET user_message_id = $1
           WHERE id = $2`,
          [userMessageId, task.id],
        );

        await manager.query(
          `INSERT INTO abi_agent_task_event (
             conversation_id,
             task_id,
             seq,
             event_type,
             payload,
             created_at
           )
           VALUES ($1, $2, 1, 'task.accepted', $3::jsonb, $4)`,
          [
            conversationId,
            task.id,
            JSON.stringify({
              taskId: task.id,
              conversationId,
              clientRequestId: task.client_request_id,
              action: effectiveAction,
              relatedTaskId: input.relatedTaskId ?? null,
              userMessageId,
              acceptedAt: toIsoString(task.accepted_at),
            }),
            now.toISOString(),
          ],
        );

        if (validatedClarification) {
          await manager.query(
            `UPDATE abi_exploration_clarification
             SET status = 'answered',
                 answered_by_task_id = $1,
                 response_payload = $2::jsonb,
                 answered_at = $3,
                 updated_at = $3
             WHERE id = $4 AND conversation_id = $5 AND owner_user_id = $6 AND status = 'open'`,
            [
              task.id,
              JSON.stringify(validatedClarification.responsePayload),
              now.toISOString(),
              validatedClarification.id,
              conversationId,
              auth.userId,
            ],
          );
        } else {
          await manager.query(
            `UPDATE abi_exploration_clarification
             SET status = 'superseded',
                 updated_at = $1
             WHERE conversation_id = $2 AND owner_user_id = $3 AND status = 'open'`,
            [now.toISOString(), conversationId, auth.userId],
          );
        }

        await manager.query(
          `UPDATE abi_agent_conversation
           SET last_activity_at = $1,
               updated_at = $1,
               context_start_task_id = CASE WHEN $3::boolean THEN $4::uuid ELSE context_start_task_id END,
               context_start_at = CASE WHEN $3::boolean THEN $5::timestamptz ELSE context_start_at END,
               active_data_source_mode = $6,
               active_data_source_id = $7::uuid,
               confirmed_context = $8::jsonb
           WHERE id = $2`,
          [
            now.toISOString(),
            conversationId,
            input.historyMode === 'current_turn_only',
            task.id,
            toIsoString(task.accepted_at),
            effectiveDataSourceScope.mode,
            effectiveDataSourceScope.mode === 'single'
              ? effectiveDataSourceScope.dataSourceId
              : null,
            JSON.stringify(nextConfirmedContext),
          ],
        );

        return {
          receipt: toTaskReceipt(task),
          replayed: false,
        };
      });
    } catch (error) {
      if (error instanceof CrossUserDeniedError) {
        await this.auditCrossUserDenied(auth, error.conversationId, error.attemptedAction, meta);
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'conversation.notFound',
        });
      }
      if (error instanceof AdmissionLimitDeniedError) {
        await this.audit.recordOperationBestEffort({
          occurredAt: this.clock.now(),
          actorUserId: auth.userId,
          actorUsername: auth.username,
          action: 'task.admission_denied',
          resourceKind: 'conversation',
          resourceId: error.conversationId,
          outcome: 'denied',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            conversationId: error.conversationId,
            reasonCode: error.reasonCode,
          },
        });
        throw error.httpException;
      }
      throw error;
    }

    // 7. Dispatch ONLY after the PG transaction has committed.
    if (!result.replayed && this.dispatcher) {
      try {
        await this.dispatcher.dispatch(result.receipt.taskId);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown dispatch error';
        this.logger.error(`Post-commit task dispatch failed for ${result.receipt.taskId}: ${message}`);
      }
    }

    return result;
  }

  async getReceipt(
    auth: AuthContext,
    conversationId: string,
    clientRequestId: string,
    meta: MutationAuditMeta,
  ): Promise<TaskReceipt> {
    const convRows = (await this.db.query(
      `SELECT owner_user_id
       FROM abi_agent_conversation
       WHERE id = $1
       LIMIT 1`,
      [conversationId],
    )) as Array<{ owner_user_id: string }>;

    const conv = convRows[0];
    if (!conv) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }
    if (conv.owner_user_id !== auth.userId) {
      await this.auditCrossUserDenied(auth, conversationId, 'receipt.read', meta);
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }

    const taskRows = (await this.db.query(
      `SELECT
         id,
         conversation_id,
         owner_user_id,
         client_request_id,
         request_fingerprint_version,
         request_fingerprint,
         action,
         status,
         reason_code,
         termination_category,
         execution_id,
         next_event_seq,
         accepted_at
       FROM abi_agent_task
       WHERE conversation_id = $1 AND client_request_id = $2
       LIMIT 1`,
      [conversationId, clientRequestId],
    )) as TaskRow[];

    if (!taskRows[0]) {
      const sealedRows = (await this.db.query(
        `SELECT sealed_at
         FROM abi_agent_request_seal
         WHERE conversation_id = $1 AND client_request_id = $2
         LIMIT 1`,
        [conversationId, clientRequestId],
      )) as Array<{ sealed_at: Date | string }>;

      if (sealedRows[0]) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'task.requestSealed',
        });
      }

      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'task.notFound',
      });
    }

    return toTaskReceipt(taskRows[0]);
  }

  /**
   * Atomically seals an unknown clientRequestId under the exact same conversation row lock
   * used by submitTask (ADR 0004 Q53).
   * - If admission committed first: returns the original TaskReceipt (no seal row created).
   * - If seal commits first (or retries): persists only identifiers, no task/message/event/quota.
   */
  async sealRequest(
    auth: AuthContext,
    conversationId: string,
    clientRequestId: string,
    meta: MutationAuditMeta,
  ): Promise<SealRequestResponse> {
    const now = this.clock.now();

    try {
      return await this.db.runInTransaction(async (manager) => {
        const convRows = (await manager.query(
          `SELECT id, owner_user_id, status
           FROM abi_agent_conversation
           WHERE id = $1
           FOR UPDATE`,
          [conversationId],
        )) as ConversationLockRow[];

        const conv = convRows[0];
        if (!conv) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'conversation.notFound',
          });
        }
        if (conv.owner_user_id !== auth.userId) {
          throw new CrossUserDeniedError(conversationId, 'request.seal');
        }

        const existingTaskRows = (await manager.query(
          `SELECT
             id,
             conversation_id,
             owner_user_id,
             client_request_id,
             request_fingerprint_version,
             request_fingerprint,
             action,
             status,
             reason_code,
             termination_category,
             execution_id,
             next_event_seq,
             accepted_at
           FROM abi_agent_task
           WHERE conversation_id = $1 AND client_request_id = $2
           LIMIT 1`,
          [conversationId, clientRequestId],
        )) as TaskRow[];

        if (existingTaskRows[0]) {
          return {
            status: 'accepted',
            receipt: toTaskReceipt(existingTaskRows[0]),
            sealedAt: null,
          };
        }

        const inserted = (await manager.query(
          `INSERT INTO abi_agent_request_seal (
             conversation_id,
             client_request_id,
             owner_user_id,
             sealed_at
           )
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (conversation_id, client_request_id) DO NOTHING
           RETURNING sealed_at`,
          [conversationId, clientRequestId, auth.userId, now.toISOString()],
        )) as Array<{ sealed_at: Date | string }>;

        if (inserted[0]) {
          return {
            status: 'sealed',
            conversationId,
            clientRequestId,
            sealedAt: toIsoString(inserted[0].sealed_at),
            receipt: null,
          };
        }

        const existingSealRows = (await manager.query(
          `SELECT sealed_at
           FROM abi_agent_request_seal
           WHERE conversation_id = $1 AND client_request_id = $2
           LIMIT 1`,
          [conversationId, clientRequestId],
        )) as Array<{ sealed_at: Date | string }>;

        return {
          status: 'sealed',
          conversationId,
          clientRequestId,
          sealedAt: toIsoString(existingSealRows[0]?.sealed_at ?? now),
          receipt: null,
        };
      });
    } catch (error) {
      if (error instanceof CrossUserDeniedError) {
        await this.auditCrossUserDenied(auth, error.conversationId, error.attemptedAction, meta);
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'conversation.notFound',
        });
      }
      if (error instanceof AdmissionLimitDeniedError) {
        await this.audit.recordOperationBestEffort({
          occurredAt: this.clock.now(),
          actorUserId: auth.userId,
          actorUsername: auth.username,
          action: 'task.admission_denied',
          resourceKind: 'conversation',
          resourceId: error.conversationId,
          outcome: 'denied',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            conversationId: error.conversationId,
            reasonCode: error.reasonCode,
          },
        });
        throw error.httpException;
      }
      throw error;
    }
  }

  /**
   * Precisely cancels a single task scoped to `(conversationId, taskId)` (ADR 0004 Q23/Q25).
   * - `accepted` -> atomically `cancelled`
   * - `running` -> atomically `cancelling`, then propagates AbortSignal and starts 5s grace timer
   * - `cancelling` / terminal states -> returns true current state with `acceptedCancel: false`
   */
  async cancelTask(
    auth: AuthContext,
    conversationId: string,
    taskId: string,
    meta: MutationAuditMeta,
  ): Promise<CancelTaskResponse> {
    const now = this.clock.now();
    const nowIso = now.toISOString();

    type PendingSseEvent = {
      readonly seq: number;
      readonly eventType: 'task.cancelled' | 'task.cancelling';
      readonly payload: Record<string, unknown>;
    };

    const emitHolder: { value: PendingSseEvent | null } = { value: null };
    let result: CancelTaskResponse;
    try {
      result = await this.db.runInTransaction(async (manager) => {
        const convRows = (await manager.query(
          `SELECT id, owner_user_id, status
           FROM abi_agent_conversation
           WHERE id = $1
           LIMIT 1`,
          [conversationId],
        )) as ConversationLockRow[];

        const conv = convRows[0];
        if (!conv) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'conversation.notFound',
          });
        }
        if (conv.owner_user_id !== auth.userId) {
          throw new CrossUserDeniedError(conversationId, 'task.cancel');
        }

        const taskRows = (await manager.query(
          `SELECT
             id,
             conversation_id,
             owner_user_id,
             client_request_id,
             request_fingerprint_version,
             request_fingerprint,
             action,
             status,
             reason_code,
             termination_category,
             execution_id,
             next_event_seq,
             accepted_at,
             cancelling_at,
             finished_at
           FROM abi_agent_task
           WHERE id = $1 AND conversation_id = $2
           FOR UPDATE`,
          [taskId, conversationId],
        )) as TaskCancelRow[];

        const task = taskRows[0];
        if (!task) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'task.notFound',
          });
        }

        const previousStatus = task.status;

        if (task.status === 'accepted') {
          const eventSeq = Math.max(
            Number(task.next_event_seq),
            this.streams?.getNextMinSeq(taskId) ?? 1,
          );
          const updated = unpackMutationRows<TaskCancelRow>(
            await manager.query(
              `UPDATE abi_agent_task
               SET status = 'cancelled',
                   reason_code = 'USER_CANCELLED',
                   termination_category = 'user_cancel',
                   finished_at = $3,
                   next_event_seq = $4,
                   updated_at = $3
               WHERE id = $1 AND conversation_id = $2 AND status = 'accepted'
               RETURNING
                 id, conversation_id, owner_user_id, client_request_id,
                 request_fingerprint_version, request_fingerprint, action,
                 status, reason_code, termination_category, execution_id,
                 next_event_seq, accepted_at, cancelling_at, finished_at`,
              [taskId, conversationId, nowIso, eventSeq + 1],
            ),
          );
          const row = updated[0]!;

          const cancelPayload = {
            taskId,
            conversationId,
            status: 'cancelled' as const,
            reasonCode: 'USER_CANCELLED',
            terminationCategory: 'user_cancel' as const,
          };

          await manager.query(
            `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
             VALUES ($1, $2, $3, 'task.cancelled', $4::jsonb, $5)`,
            [
              conversationId,
              taskId,
              eventSeq,
              JSON.stringify(cancelPayload),
              nowIso,
            ],
          );

          await this.audit.recordOperation(
            {
              occurredAt: now,
              actorUserId: auth.userId,
              actorUsername: auth.username,
              action: 'task.cancelled',
              resourceKind: 'task',
              resourceId: taskId,
              outcome: 'allowed',
              httpMethod: meta.httpMethod,
              httpPath: meta.httpPath,
              ipAddress: meta.ipAddress,
              userAgent: meta.userAgent,
              detail: {
                conversationId,
                previousStatus,
                status: 'cancelled',
                reasonCode: 'USER_CANCELLED',
              },
            },
            manager,
          );

          emitHolder.value = {
            seq: eventSeq,
            eventType: 'task.cancelled',
            payload: cancelPayload,
          };

          return {
            conversationId: row.conversation_id,
            taskId: row.id,
            status: row.status,
            previousStatus,
            acceptedCancel: true,
            reasonCode: row.reason_code,
            terminationCategory: row.termination_category,
            cancellingAt: row.cancelling_at ? toIsoString(row.cancelling_at) : null,
            finishedAt: row.finished_at ? toIsoString(row.finished_at) : null,
          };
        }

        if (task.status === 'running') {
          const eventSeq = Math.max(
            Number(task.next_event_seq),
            this.streams?.getNextMinSeq(taskId) ?? 1,
          );
          const updated = unpackMutationRows<TaskCancelRow>(
            await manager.query(
              `UPDATE abi_agent_task
               SET status = 'cancelling',
                   reason_code = 'USER_CANCELLED',
                   termination_category = 'user_cancel',
                   cancelling_at = $3,
                   next_event_seq = $4,
                   updated_at = $3
               WHERE id = $1 AND conversation_id = $2 AND status = 'running'
               RETURNING
                 id, conversation_id, owner_user_id, client_request_id,
                 request_fingerprint_version, request_fingerprint, action,
                 status, reason_code, termination_category, execution_id,
                 next_event_seq, accepted_at, cancelling_at, finished_at`,
              [taskId, conversationId, nowIso, eventSeq + 1],
            ),
          );
          const row = updated[0]!;

          const cancellingPayload = {
            taskId,
            conversationId,
            status: 'cancelling' as const,
            reasonCode: 'USER_CANCELLED',
            terminationCategory: 'user_cancel' as const,
          };

          await manager.query(
            `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
             VALUES ($1, $2, $3, 'task.cancelling', $4::jsonb, $5)`,
            [
              conversationId,
              taskId,
              eventSeq,
              JSON.stringify(cancellingPayload),
              nowIso,
            ],
          );

          await this.audit.recordOperation(
            {
              occurredAt: now,
              actorUserId: auth.userId,
              actorUsername: auth.username,
              action: 'task.cancel_requested',
              resourceKind: 'task',
              resourceId: taskId,
              outcome: 'allowed',
              httpMethod: meta.httpMethod,
              httpPath: meta.httpPath,
              ipAddress: meta.ipAddress,
              userAgent: meta.userAgent,
              detail: {
                conversationId,
                previousStatus,
                status: 'cancelling',
                reasonCode: 'USER_CANCELLED',
              },
            },
            manager,
          );

          emitHolder.value = {
            seq: eventSeq,
            eventType: 'task.cancelling',
            payload: cancellingPayload,
          };

          return {
            conversationId: row.conversation_id,
            taskId: row.id,
            status: row.status,
            previousStatus,
            acceptedCancel: true,
            reasonCode: row.reason_code,
            terminationCategory: row.termination_category,
            cancellingAt: row.cancelling_at ? toIsoString(row.cancelling_at) : null,
            finishedAt: row.finished_at ? toIsoString(row.finished_at) : null,
          };
        }

        // Duplicate cancel on `cancelling` or any terminal state returns real state without rewriting it.
        return {
          conversationId: task.conversation_id,
          taskId: task.id,
          status: task.status,
          previousStatus,
          acceptedCancel: false,
          reasonCode: task.reason_code,
          terminationCategory: task.termination_category,
          cancellingAt: task.cancelling_at ? toIsoString(task.cancelling_at) : null,
          finishedAt: task.finished_at ? toIsoString(task.finished_at) : null,
        };
      });
    } catch (error) {
      if (error instanceof CrossUserDeniedError) {
        await this.auditCrossUserDenied(auth, error.conversationId, error.attemptedAction, meta);
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'conversation.notFound',
        });
      }
      if (error instanceof AdmissionLimitDeniedError) {
        await this.audit.recordOperationBestEffort({
          occurredAt: this.clock.now(),
          actorUserId: auth.userId,
          actorUsername: auth.username,
          action: 'task.admission_denied',
          resourceKind: 'conversation',
          resourceId: error.conversationId,
          outcome: 'denied',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            conversationId: error.conversationId,
            reasonCode: error.reasonCode,
          },
        });
        throw error.httpException;
      }
      throw error;
    }

    // After commit: notify active SSE subscribers, propagate AbortSignal, and enforce grace window.
    if (emitHolder.value) {
      this.streams?.publishPersistedEvent({
        conversationId,
        taskId,
        seq: emitHolder.value.seq,
        eventType: emitHolder.value.eventType,
        payload: emitHolder.value.payload,
        at: nowIso,
      });
    }
    if (result.acceptedCancel && result.status === 'cancelling') {
      this.aborter?.abortTask(taskId);
      this.scheduleCancelGraceTimeout(conversationId, taskId);
    }

    return result;
  }

  private scheduleCancelGraceTimeout(conversationId: string, taskId: string): void {
    this.clearCancelGraceTimer(taskId);
    const timer = setTimeout(() => {
      this.cancelGraceTimers.delete(taskId);
      void this.forceFinalizeCancellingTask(conversationId, taskId).catch((error) => {
        const msg = error instanceof Error ? error.message : 'unknown error';
        this.logger.warn(`Failed to force-finalize cancelling task ${taskId}: ${msg}`);
      });
    }, this.cancelGraceMs);
    timer.unref?.();
    this.cancelGraceTimers.set(taskId, timer);
  }

  /**
   * Forces `cancelling -> cancelled` after the grace window expires so late executor
   * callbacks cannot leave a task stuck or overwrite a terminal state.
   */
  async forceFinalizeCancellingTask(conversationId: string, taskId: string): Promise<boolean> {
    const nowIso = this.clock.now().toISOString();
    const outcome = await this.db.runInTransaction(async (manager) => {
      const updated = unpackMutationRows<{
        id: string;
        assistant_message_id: string | null;
        next_event_seq: number;
        termination_category: TaskTerminationCategory | null;
      }>(
        await manager.query(
          `UPDATE abi_agent_task
           SET status = 'cancelled',
               reason_code = COALESCE(reason_code, 'USER_CANCELLED'),
               termination_category = COALESCE(termination_category, 'user_cancel'),
               finished_at = $3,
               next_event_seq = GREATEST(next_event_seq, $4) + 1,
               updated_at = $3
           WHERE id = $1
             AND conversation_id = $2
             AND status = 'cancelling'
           RETURNING id, assistant_message_id, next_event_seq, termination_category`,
          [taskId, conversationId, nowIso, this.streams?.getNextMinSeq(taskId) ?? 1],
        ),
      );
      const row = updated[0];
      if (!row) {
        return { finalized: false as const };
      }

      const eventSeq = Number(row.next_event_seq) - 1;
      if (row.assistant_message_id) {
        if (row.termination_category === 'security') {
          await manager.query(
            `UPDATE abi_agent_message
             SET status = 'hidden',
                 content = '',
                 covered_event_seq = $2,
                 updated_at = $3
             WHERE id = $1`,
            [row.assistant_message_id, eventSeq, nowIso],
          );
        } else {
          await manager.query(
            `UPDATE abi_agent_message
             SET status = CASE WHEN status = 'hidden' THEN 'hidden' WHEN length(content) > 0 THEN 'partial' ELSE 'failed' END,
                 covered_event_seq = $2,
                 updated_at = $3
             WHERE id = $1 AND status = 'streaming'`,
            [row.assistant_message_id, eventSeq, nowIso],
          );
        }
      }

      const gracePayload = {
        taskId,
        conversationId,
        status: 'cancelled' as const,
        reasonCode: 'USER_CANCELLED',
        terminationCategory: row.termination_category ?? ('user_cancel' as const),
        graceExpired: true,
      };

      await manager.query(
        `INSERT INTO abi_agent_task_event (conversation_id, task_id, seq, event_type, payload, created_at)
         VALUES ($1, $2, $3, 'task.cancelled', $4::jsonb, $5)`,
        [
          conversationId,
          taskId,
          eventSeq,
          JSON.stringify(gracePayload),
          nowIso,
        ],
      );

      return {
        finalized: true as const,
        isSecurity: row.termination_category === 'security',
        eventSeq,
        gracePayload,
      };
    });

    if (!outcome.finalized) {
      return false;
    }

    if (outcome.isSecurity) {
      this.streams?.terminateTaskForSecurity(taskId, conversationId);
    } else {
      this.streams?.publishPersistedEvent({
        conversationId,
        taskId,
        seq: outcome.eventSeq,
        eventType: 'task.cancelled',
        payload: outcome.gracePayload,
        at: nowIso,
      });
    }

    return true;
  }

  /**
   * Atomically claims an `accepted` task for a single executor instance.
   * Only the caller that successfully transitions `accepted -> running` gets a non-null result.
   */
  async claimTask(taskId: string, executionId: string): Promise<ClaimedTask | null> {
    const nowIso = this.clock.now().toISOString();
    const updated = unpackMutationRows<TaskRow>(
      await this.db.query(
        `UPDATE abi_agent_task
         SET status = 'running',
             execution_id = $2,
             claimed_at = $3,
             started_at = $3,
             updated_at = $3
         WHERE id = $1
           AND status = 'accepted'
         RETURNING
           id,
           conversation_id,
           owner_user_id,
           client_request_id,
           request_fingerprint_version,
           request_fingerprint,
           action,
           status,
           reason_code,
           termination_category,
           execution_id,
           next_event_seq,
           accepted_at`,
        [taskId, executionId, nowIso],
      ),
    );

    const row = updated[0];
    if (!row || !row.execution_id) {
      return null;
    }
    return {
      taskId: row.id,
      conversationId: row.conversation_id,
      ownerUserId: row.owner_user_id,
      clientRequestId: row.client_request_id,
      executionId: row.execution_id,
      status: row.status,
    };
  }

  /**
   * Executes a guarded state transition verifying task ID, execution identity, expected status,
   * and the ADR 0004 seven-state machine.
   */
  async transitionTask(input: TransitionTaskInput): Promise<TaskReceipt | null> {
    if (!canTransitionTaskStatus(input.expectedStatus, input.nextStatus)) {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'task.invalidTransition',
      });
    }

    const isTerminal =
      input.nextStatus === 'succeeded' ||
      input.nextStatus === 'failed' ||
      input.nextStatus === 'cancelled' ||
      input.nextStatus === 'interrupted';
    const isCancelling = input.nextStatus === 'cancelling';
    const nowIso = this.clock.now().toISOString();

    return this.db.runInTransaction(async (manager) => {
      const updated = unpackMutationRows<TaskRow>(
        await manager.query(
          `UPDATE abi_agent_task
           SET status = $4,
               reason_code = COALESCE($5, reason_code),
               termination_category = COALESCE($6, termination_category),
               cancelling_at = CASE WHEN $7::boolean THEN $8::timestamptz ELSE cancelling_at END,
               finished_at = CASE WHEN $9::boolean THEN $8::timestamptz ELSE finished_at END,
               next_event_seq = CASE WHEN $10::boolean THEN next_event_seq + 1 ELSE next_event_seq END,
               updated_at = $8
           WHERE id = $1
             AND execution_id = $2
             AND status = $3
           RETURNING
             id,
             conversation_id,
             owner_user_id,
             client_request_id,
             request_fingerprint_version,
             request_fingerprint,
             action,
             status,
             reason_code,
             termination_category,
             execution_id,
             next_event_seq,
             accepted_at`,
          [
            input.taskId,
            input.executionId,
            input.expectedStatus,
            input.nextStatus,
            input.reasonCode ?? null,
            input.terminationCategory ?? null,
            isCancelling,
            nowIso,
            isTerminal,
            Boolean(input.eventType),
          ],
        ),
      );

      const row = updated[0];
      if (!row) {
        return null;
      }

      if (input.eventType) {
        const eventSeq = row.next_event_seq - 1;
        await manager.query(
          `INSERT INTO abi_agent_task_event (
             conversation_id,
             task_id,
             seq,
             event_type,
             payload,
             created_at
           )
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
          [
            row.conversation_id,
            row.id,
            eventSeq,
            input.eventType,
            JSON.stringify(input.eventPayload ?? { status: row.status }),
            nowIso,
          ],
        );
      }

      return toTaskReceipt(row);
    });
  }

  private async resolveAuthorizedModel(
    manager: EntityManager,
    userId: string,
    explicitModelId: string | null | undefined,
    conversationLastModelId: string | null,
  ): Promise<AuthorizedModelRow> {
    const baseSql = `
      SELECT
        m.id,
        m.provider_id,
        p.name AS provider_name,
        p.protocol AS provider_protocol,
        p.config_version AS provider_config_version,
        m.config_version AS model_config_version,
        m.upstream_model_id,
        m.display_name,
        m.context_window_tokens,
        m.max_output_tokens,
        m.currency,
        m.input_price_per_million,
        m.output_price_per_million,
        m.cache_read_price_per_million,
        m.cache_write_price_per_million
      FROM abi_model m
      INNER JOIN abi_model_provider p ON p.id = m.provider_id
      WHERE p.status = 'active'
        AND m.status = 'active'
        AND m.text_ready = true
        AND m.streaming_ready = true
        AND EXISTS (
          SELECT 1
          FROM abi_resource_grant rg
          INNER JOIN abi_role_member rm ON rm.role_id = rg.subject_id
          WHERE rg.revoked_at IS NULL
            AND rg.subject_type = 'role'
            AND rg.resource_kind = 'model'
            AND rg.action = 'use'
            AND rg.resource_id = m.id::text
            AND rm.user_id = $1
        )`;

    if (typeof explicitModelId === 'string') {
      const rows = (await manager.query(`${baseSql} AND m.id = $2 LIMIT 1`, [
        userId,
        explicitModelId,
      ])) as AuthorizedModelRow[];
      if (!rows[0]) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'task.modelUnavailable',
        });
      }
      return rows[0];
    }

    // No explicit model selected: prefer conversation's last model. If it is no longer
    // available, require explicit reconfirmation instead of silently switching providers (ADR 0004 Q15).
    if (conversationLastModelId) {
      const lastRows = (await manager.query(`${baseSql} AND m.id = $2 LIMIT 1`, [
        userId,
        conversationLastModelId,
      ])) as AuthorizedModelRow[];
      if (!lastRows[0]) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'task.modelReconfirmationRequired',
        });
      }
      return lastRows[0];
    }

    // No explicit or conversation-level model: check instance default, then single-candidate fallback.
    const available = (await manager.query(
      `${baseSql} ORDER BY m.display_name ASC, m.created_at DESC`,
      [userId],
    )) as AuthorizedModelRow[];

    if (available.length === 0) {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'task.modelUnavailable',
      });
    }

    const defaultSetting = (await manager.query(
      `SELECT value FROM abi_system_setting WHERE key = 'model.defaultModelId'`,
    )) as Array<{ value: unknown }>;
    const configuredDefaultId =
      typeof defaultSetting[0]?.value === 'string' ? defaultSetting[0].value : null;

    if (configuredDefaultId) {
      const match = available.find((m) => m.id === configuredDefaultId);
      if (match) {
        return match;
      }
    }

    if (available.length === 1) {
      return available[0]!;
    }

    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      messageKey: 'task.modelSelectionRequired',
    });
  }

  private async auditCrossUserDenied(
    auth: AuthContext,
    conversationId: string,
    attemptedAction: 'task.submit' | 'receipt.read' | 'request.seal' | 'task.cancel',
    meta: MutationAuditMeta,
  ): Promise<void> {
    await this.audit.recordOperationBestEffort({
      actorUserId: auth.userId,
      actorUsername: auth.username,
      action: 'conversation.cross_user_access_denied',
      resourceKind: 'conversation',
      resourceId: conversationId,
      outcome: 'denied',
      httpMethod: meta.httpMethod,
      httpPath: meta.httpPath,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      detail: {
        attemptedAction,
        reasonCode: 'NOT_OWNER',
      },
    });
  }
}
