import { TASK_MAX_TOOL_CALLS, type FunctionPermission } from '@abi/shared';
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

export interface ToolResourceScope {
  readonly kind: string;
  readonly id: string;
}

export interface ToolExecutionContext {
  readonly toolCallId: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

export interface ToolExecutionOutput {
  readonly summary: string;
  readonly data?: Record<string, unknown>;
}

export interface AgentToolSpec<TParams = any> {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly requiredPermissions: readonly FunctionPermission[];
  readonly resourceScope?: ToolResourceScope;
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
  readonly allowTestTools?: boolean;
}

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

function toSafeErrorCode(error: unknown): string {
  if (error instanceof Error && /^[A-Z0-9_]{3,64}$/.test(error.message)) {
    return error.message;
  }
  return 'TOOL_EXECUTION_FAILED';
}

function errorToolResult(code: string, message: string): AgentToolResult<{ code: string }> {
  return {
    content: [{ type: 'text', text: message }],
    details: { code },
    isError: true,
  };
}

/**
 * Production tool registry.
 * Starts completely empty in M3 — no data source, SQL, shell, arbitrary code,
 * or dynamic package installation tools exist here.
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
    const out: AgentToolSpec[] = [];
    for (const spec of this.specs.values()) {
      if (spec.isTestOnly && !allowTestTools) continue;
      if (!hasAllPermissions(input.permissions, spec.requiredPermissions)) continue;
      if (!hasResourceScope(input.resourceScopes, spec.resourceScope)) continue;
      out.push(spec);
    }
    return out;
  }
}

export interface CreateGuardedAgentToolsInput {
  readonly specs: readonly AgentToolSpec[];
  readonly permissions: () => readonly FunctionPermission[];
  readonly resourceScopes: () => readonly ToolResourceScope[];
  readonly maxToolCalls?: number;
  readonly reserveBudget: (maxToolCalls: number) => Promise<number | null>;
  readonly recordEvent: (event: SanitizedToolEvent) => Promise<void>;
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
 * Re-validates cancellation, tool existence, permissions, resource scope, Zod parameter schema,
 * and atomic tool call budget BEFORE calling any tool implementation.
 * Raw arguments, raw results, and secrets are never persisted in tool events.
 */
export function createGuardedAgentTools(
  input: CreateGuardedAgentToolsInput,
): GuardedAgentToolsBundle {
  const maxToolCalls = input.maxToolCalls ?? DEFAULT_TOOL_CALL_BUDGET;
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
    | { readonly ok: false; readonly code: string; readonly reason: string }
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

    if (
      !hasAllPermissions(input.permissions(), spec.requiredPermissions) ||
      !hasResourceScope(input.resourceScopes(), spec.resourceScope)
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
      return { block: true, reason: check.reason };
    }
    return undefined;
  };

  const tools: AgentTool<any, any>[] = input.specs.map((spec) => ({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    parameters: spec.parametersJsonSchema as Record<string, unknown>,
    async execute(toolCallId, rawArgs, signal, onUpdate) {
      const check = await validateEligibilityAndArgs(toolCallId, spec.name, rawArgs, signal);
      if (!check.ok) {
        return errorToolResult(check.code, check.reason);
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
          content: [{ type: 'text', text: safeSummary ?? 'ok' }],
          details: { status: 'completed', durationMs },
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
    },
  }));

  return { tools, beforeToolCall };
}
