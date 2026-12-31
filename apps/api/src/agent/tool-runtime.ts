import {
  TASK_MAX_TOOL_CALLS,
  type DataSourceScope,
  type DataSourceScopeMode,
  type ExplorationClarificationRequestedPayload,
  type ExplorationPresentationReadyPayload,
  type ExplorationQueryExecutedPayload,
  type FunctionPermission,
} from '@abi/shared';
import type {
  AgentTool,
  AgentToolResult,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from '@earendil-works/pi-agent-core';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { redactSensitiveText } from '../core/security/redact.js';

export const DEFAULT_TOOL_CALL_BUDGET = TASK_MAX_TOOL_CALLS;
export const DEFAULT_MAX_READONLY_CONCURRENCY = 2;

export interface ToolResourceScope {
  readonly kind: string;
  readonly id: string;
}

export interface ToolTaskRuntimeContext {
  readonly conversationId: string;
  readonly taskId: string;
  readonly ownerUserId: string;
  readonly ownerUsername: string;
  readonly modelId: string;
  readonly providerId: string;
  readonly taskSalt: string;
  readonly dataSourceScope: DataSourceScope;
  readonly onClarificationRequested?: (
    clarificationId: string,
    payload?: ExplorationClarificationRequestedPayload,
  ) => void | Promise<void>;
  readonly onQueryExecuted?: (
    payload: ExplorationQueryExecutedPayload,
  ) => void | Promise<void>;
  readonly onPresentationReady?: (
    payload: ExplorationPresentationReadyPayload,
  ) => void | Promise<void>;
}

export interface ToolExecutionContext {
  readonly toolCallId: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
  readonly runtime?: ToolTaskRuntimeContext;
}

export interface ToolExecutionOutput {
  readonly summary: string;
  readonly data?: Record<string, unknown>;
  /** Optional structured Model View payload returned to the LLM (never persisted raw in tool events). */
  readonly modelPayload?: unknown;
  readonly isError?: boolean;
  readonly errorCode?: string;
  /** Hint to Pi Agent to stop the loop after the current tool batch (e.g. request_clarification). */
  readonly terminate?: boolean;
}

export interface AgentToolSpec<TParams = any> {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly requiredPermissions: readonly FunctionPermission[];
  readonly resourceScope?: ToolResourceScope;
  /**
   * Allowed conversation dataSourceScope modes for exposing this tool.
   * When omitted, the tool is not gated by dataSourceScope (preserves M3 test-only tools).
   */
  readonly allowedScopeModes?: readonly DataSourceScopeMode[];
  /**
   * Execution concurrency mode inside a single task turn.
   * Read-only exploration tools use 'parallel' (bounded at max 2);
   * clarification and presentation tools use 'sequential'.
   */
  readonly executionMode?: 'parallel' | 'sequential';
  readonly isTestOnly?: boolean;
  readonly parametersSchema: z.ZodType<TParams>;
  readonly parametersJsonSchema: Record<string, unknown>;
  execute(args: TParams, context: ToolExecutionContext): Promise<ToolExecutionOutput>;
}

export type SanitizedToolEventType = 'tool.started' | 'tool.completed' | 'tool.failed';

export interface SanitizedToolEvent {
  readonly eventType: SanitizedToolEventType;
  readonly payload: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly status: 'started' | 'completed' | 'failed';
    readonly durationMs?: number;
    readonly errorCode?: string;
    readonly message?: string;
  };
}

export interface ToolFilterInput {
  readonly permissions: readonly FunctionPermission[];
  readonly resourceScopes: readonly ToolResourceScope[];
  readonly dataSourceScope?: DataSourceScope;
  readonly allowTestTools?: boolean;
}

export type ToolLiveCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
      readonly terminate?: boolean;
    };

function hasAllPermissions(
  granted: readonly FunctionPermission[],
  required: readonly FunctionPermission[],
): boolean {
  if (required.length === 0) return true;
  const set = new Set<string>(granted);
  return required.every((perm) => set.has(perm));
}

function hasResourceScope(
  granted: readonly ToolResourceScope[],
  required?: ToolResourceScope,
): boolean {
  if (!required) return true;
  return granted.some((s) => s.kind === required.kind && s.id === required.id);
}

function sanitizeShortText(value: unknown, maxLen = 160): string | undefined {
  if (typeof value !== 'string') return undefined;
  const redacted = redactSensitiveText(value).trim();
  if (!redacted) return undefined;
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}…` : redacted;
}

function formatModelPayloadText(payload: unknown): string {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return redactSensitiveText(serialized);
}

function toSafeErrorCode(error: unknown): string {
  if (error instanceof Error && /^[A-Z0-9_]{3,64}$/.test(error.message)) {
    return error.message;
  }
  return 'TOOL_EXECUTION_FAILED';
}

function errorToolResult(
  code: string,
  message: string,
  terminate?: boolean,
): AgentToolResult<{ code: string }> {
  return {
    content: [{ type: 'text', text: message }],
    details: { code },
    isError: true,
    ...(terminate ? { terminate: true } : {}),
  };
}

class BoundedToolConcurrencyGate {
  private activeParallel = 0;
  private serialActive = false;
  private readonly waiters: Array<{
    readonly mode: 'parallel' | 'sequential';
    readonly grant: () => void;
  }> = [];

  constructor(private readonly maxParallel: number) {}

  async run<T>(mode: 'parallel' | 'sequential', fn: () => Promise<T>): Promise<T> {
    await this.acquire(mode);
    try {
      return await fn();
    } finally {
      this.release(mode);
    }
  }

  private acquire(mode: 'parallel' | 'sequential'): Promise<void> {
    if (this.canStart(mode)) {
      this.markStarted(mode);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push({ mode, grant: resolve });
    });
  }

  private canStart(mode: 'parallel' | 'sequential'): boolean {
    if (mode === 'sequential') {
      return !this.serialActive && this.activeParallel === 0;
    }
    return !this.serialActive && this.activeParallel < this.maxParallel;
  }

  private markStarted(mode: 'parallel' | 'sequential'): void {
    if (mode === 'sequential') {
      this.serialActive = true;
    } else {
      this.activeParallel += 1;
    }
  }

  private release(mode: 'parallel' | 'sequential'): void {
    if (mode === 'sequential') {
      this.serialActive = false;
    } else {
      this.activeParallel = Math.max(0, this.activeParallel - 1);
    }
    this.drainWaiters();
  }

  private drainWaiters(): void {
    while (this.waiters.length > 0) {
      const head = this.waiters[0]!;
      if (!this.canStart(head.mode)) {
        break;
      }
      this.waiters.shift();
      this.markStarted(head.mode);
      head.grant();
    }
  }
}

/**
 * Production tool registry.
 * Starts empty when constructed directly; `ExplorationToolsService` registers the
 * 5 controlled read-only exploration tools in `AgentModule`.
 * Test-only tools may only be registered when `allowTestTools` is explicitly true.
 */
@Injectable()
export class ToolRegistry {
  private readonly specs = new Map<string, AgentToolSpec>();

  listAllNames(): string[] {
    return [...this.specs.keys()];
  }

  register(spec: AgentToolSpec, options?: { readonly allowTestTools?: boolean }): void {
    const allowTestTools = options?.allowTestTools ?? false;
    if (spec.isTestOnly && !allowTestTools) {
      throw new Error(`Refused to register test-only tool "${spec.name}" in production registry`);
    }
    this.specs.set(spec.name, spec);
  }

  filterForTask(input: ToolFilterInput): AgentToolSpec[] {
    const allowTestTools = input.allowTestTools ?? false;
    const scopeMode: DataSourceScopeMode = input.dataSourceScope?.mode ?? 'none';
    const out: AgentToolSpec[] = [];
    for (const spec of this.specs.values()) {
      if (spec.isTestOnly && !allowTestTools) continue;
      if (spec.allowedScopeModes && !spec.allowedScopeModes.includes(scopeMode)) continue;
      if (!hasAllPermissions(input.permissions, spec.requiredPermissions)) continue;
      if (!hasResourceScope(input.resourceScopes, spec.resourceScope)) continue;
      out.push(spec);
    }
    return out;
  }
}

export interface CreateGuardedAgentToolsInput {
  readonly specs: readonly AgentToolSpec[];
  readonly permissions: () => readonly FunctionPermission[] | Promise<readonly FunctionPermission[]>;
  readonly resourceScopes: () => readonly ToolResourceScope[] | Promise<readonly ToolResourceScope[]>;
  readonly maxToolCalls?: number;
  readonly maxReadOnlyConcurrency?: number;
  readonly reserveBudget: (maxToolCalls: number) => Promise<number | null>;
  readonly recordEvent: (event: SanitizedToolEvent) => Promise<void>;
  readonly liveCheck?: (
    spec: AgentToolSpec,
    parsedArgs: unknown,
    signal?: AbortSignal,
  ) => Promise<ToolLiveCheckResult>;
  readonly shouldTerminateAfterCall?: () => boolean;
  readonly runtime?: ToolTaskRuntimeContext;
  readonly signal?: AbortSignal;
}

export interface GuardedAgentToolsBundle {
  readonly tools: AgentTool<any, any>[];
  readonly beforeToolCall: (
    ctx: BeforeToolCallContext,
    signal?: AbortSignal,
  ) => Promise<BeforeToolCallResult | undefined>;
}

/**
 * Wraps filtered tool specs into Pi `AgentTool[]` plus a `beforeToolCall` guard.
 * Re-validates cancellation, tool existence, live permissions, live resource scope,
 * Zod parameter schema, custom live check (e.g. data source status/grant/clarification),
 * and atomic tool call budget BEFORE calling any tool implementation.
 * Raw arguments, raw results, SQL, and secrets are never persisted in tool events.
 */
export function createGuardedAgentTools(
  input: CreateGuardedAgentToolsInput,
): GuardedAgentToolsBundle {
  const maxToolCalls = input.maxToolCalls ?? DEFAULT_TOOL_CALL_BUDGET;
  const maxConcurrency = Math.max(1, input.maxReadOnlyConcurrency ?? DEFAULT_MAX_READONLY_CONCURRENCY);
  const concurrencyGate = new BoundedToolConcurrencyGate(maxConcurrency);
  const specMap = new Map<string, AgentToolSpec>();
  for (const spec of input.specs) {
    specMap.set(spec.name, spec);
  }

  const validateEligibilityAndArgs = async (
    toolCallId: string,
    toolName: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly spec: AgentToolSpec; readonly parsedArgs: unknown }
    | {
        readonly ok: false;
        readonly code: string;
        readonly reason: string;
        readonly terminate?: boolean;
      }
  > => {
    if (signal?.aborted || input.signal?.aborted) {
      await input.recordEvent({
        eventType: 'tool.failed',
        payload: {
          toolCallId,
          toolName,
          status: 'failed',
          errorCode: 'ABORTED',
          message: 'Tool call cancelled before execution',
        },
      });
      return { ok: false, code: 'ABORTED', reason: 'Task cancelled' };
    }

    if (input.shouldTerminateAfterCall?.()) {
      await input.recordEvent({
        eventType: 'tool.failed',
        payload: {
          toolCallId,
          toolName,
          status: 'failed',
          errorCode: 'CLARIFICATION_PENDING',
          message: 'Tool call skipped because clarification was requested',
        },
      });
      return {
        ok: false,
        code: 'CLARIFICATION_PENDING',
        reason: 'Stopped for clarification',
        terminate: true,
      };
    }

    const spec = specMap.get(toolName);
    if (!spec) {
      await input.recordEvent({
        eventType: 'tool.failed',
        payload: {
          toolCallId,
          toolName: 'unknown',
          status: 'failed',
          errorCode: 'TOOL_UNKNOWN',
          message: 'Tool is not registered or not allowed for this task',
        },
      });
      return { ok: false, code: 'TOOL_UNKNOWN', reason: 'Unknown or disallowed tool' };
    }

    const [grantedPermissions, grantedScopes] = await Promise.all([
      input.permissions(),
      input.resourceScopes(),
    ]);
    if (
      !hasAllPermissions(grantedPermissions, spec.requiredPermissions) ||
      !hasResourceScope(grantedScopes, spec.resourceScope)
    ) {
      await input.recordEvent({
        eventType: 'tool.failed',
        payload: {
          toolCallId,
          toolName: spec.name,
          status: 'failed',
          errorCode: 'TOOL_UNAUTHORIZED',
          message: 'Permission or resource scope denied before execution',
        },
      });
      return { ok: false, code: 'TOOL_UNAUTHORIZED', reason: 'Unauthorized tool call' };
    }

    const parsed = spec.parametersSchema.safeParse(rawArgs);
    if (!parsed.success) {
      await input.recordEvent({
        eventType: 'tool.failed',
        payload: {
          toolCallId,
          toolName: spec.name,
          status: 'failed',
          errorCode: 'TOOL_INVALID_ARGS',
          message: 'Tool arguments failed schema validation',
        },
      });
      return { ok: false, code: 'TOOL_INVALID_ARGS', reason: 'Invalid tool arguments' };
    }

    if (input.liveCheck) {
      const check = await input.liveCheck(spec, parsed.data, signal ?? input.signal);
      if (!check.ok) {
        await input.recordEvent({
          eventType: 'tool.failed',
          payload: {
            toolCallId,
            toolName: spec.name,
            status: 'failed',
            errorCode: check.code,
            message: sanitizeShortText(check.reason) ?? 'Denied by live guard',
          },
        });
        return {
          ok: false,
          code: check.code,
          reason: sanitizeShortText(check.reason) ?? 'Denied by live guard',
          ...(check.terminate ? { terminate: true } : {}),
        };
      }
    }

    return { ok: true, spec, parsedArgs: parsed.data };
  };

  const beforeToolCall = async (
    ctx: BeforeToolCallContext,
    signal?: AbortSignal,
  ): Promise<BeforeToolCallResult | undefined> => {
    const check = await validateEligibilityAndArgs(
      ctx.toolCall.id,
      ctx.toolCall.name,
      ctx.args,
      signal,
    );
    if (!check.ok) {
      return {
        block: true,
        reason: check.reason,
        ...(check.terminate ? { terminate: true } : {}),
      };
    }
    return undefined;
  };

  const tools: AgentTool<any, any>[] = input.specs.map((spec) => ({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    parameters: spec.parametersJsonSchema as Record<string, unknown>,
    ...(spec.executionMode ? { executionMode: spec.executionMode } : {}),
    async execute(toolCallId, rawArgs, signal, onUpdate) {
      const mode: 'parallel' | 'sequential' = spec.executionMode ?? 'parallel';
      return concurrencyGate.run(mode, async () => {
        const check = await validateEligibilityAndArgs(toolCallId, spec.name, rawArgs, signal);
        if (!check.ok) {
          return errorToolResult(check.code, check.reason, check.terminate);
        }

        // Pre-deduct tool call budget atomically BEFORE invoking the tool implementation.
        const reservedCount = await input.reserveBudget(maxToolCalls);
        if (reservedCount === null) {
          await input.recordEvent({
            eventType: 'tool.failed',
            payload: {
              toolCallId,
              toolName: spec.name,
              status: 'failed',
              errorCode: 'TOOL_BUDGET_EXCEEDED',
              message: 'Tool call budget exhausted',
            },
          });
          return errorToolResult('TOOL_BUDGET_EXCEEDED', 'Tool call budget exhausted');
        }

        const startedAt = Date.now();
        await input.recordEvent({
          eventType: 'tool.started',
          payload: {
            toolCallId,
            toolName: spec.name,
            status: 'started',
          },
        });

        try {
          const output = await spec.execute(check.parsedArgs, {
            toolCallId,
            signal: signal ?? input.signal,
            runtime: input.runtime,
            onProgress: onUpdate
              ? (message) => {
                  const safeMsg = sanitizeShortText(message) ?? 'working';
                  onUpdate({
                    content: [{ type: 'text', text: safeMsg }],
                    details: { progress: safeMsg },
                  });
                }
              : undefined,
          });

          const durationMs = Math.max(0, Date.now() - startedAt);
          const safeSummary = sanitizeShortText(output.summary);
          const modelText =
            output.modelPayload !== undefined
              ? formatModelPayloadText(output.modelPayload)
              : (safeSummary ?? 'ok');

          if (output.isError) {
            await input.recordEvent({
              eventType: 'tool.failed',
              payload: {
                toolCallId,
                toolName: spec.name,
                status: 'failed',
                durationMs,
                errorCode: output.errorCode ?? 'TOOL_EXECUTION_FAILED',
                message: safeSummary ?? 'Tool execution failed',
              },
            });
            return {
              content: [{ type: 'text', text: modelText }],
              details: {
                status: 'failed',
                code: output.errorCode ?? 'TOOL_EXECUTION_FAILED',
                durationMs,
              },
              isError: true,
              ...(output.terminate ? { terminate: true } : {}),
            };
          }

          await input.recordEvent({
            eventType: 'tool.completed',
            payload: {
              toolCallId,
              toolName: spec.name,
              status: 'completed',
              durationMs,
            },
          });

          return {
            content: [{ type: 'text', text: modelText }],
            details: { status: 'completed', durationMs },
            ...(output.terminate ? { terminate: true } : {}),
          };
        } catch (error) {
          const durationMs = Math.max(0, Date.now() - startedAt);
          const errorCode = toSafeErrorCode(error);
          await input.recordEvent({
            eventType: 'tool.failed',
            payload: {
              toolCallId,
              toolName: spec.name,
              status: 'failed',
              durationMs,
              errorCode,
              message: 'Tool execution failed',
            },
          });
          return errorToolResult(errorCode, 'Tool execution failed');
        }
      });
    },
  }));

  return { tools, beforeToolCall };
}
