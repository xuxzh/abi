import { runAgentLoop, type AgentContext, type AgentEvent, type StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type Usage,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_TOOL_CALL_BUDGET,
  ToolRegistry,
  createGuardedAgentTools,
  type AgentToolSpec,
  type SanitizedToolEvent,
} from './tool-runtime.js';

function emptyUsage(): Usage {
  return {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

const TEST_MODEL: Model<any> = {
  id: 'fake-model',
  name: 'Fake Model',
  api: 'openai-completions',
  provider: 'fake',
  baseUrl: '',
  input: ['text'],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 1024,
};

const STUB_ASSISTANT_MSG: AssistantMessage = {
  role: 'assistant',
  content: [],
  api: 'openai-completions',
  provider: 'fake',
  model: 'fake-model',
  usage: emptyUsage(),
  stopReason: 'toolUse',
  timestamp: 0,
};

function makeEchoTool(
  executeSpy: AgentToolSpec<{ message: string; secret?: string }>['execute'],
  overrides?: Partial<AgentToolSpec<{ message: string; secret?: string }>>,
): AgentToolSpec<{ message: string; secret?: string }> {
  return {
    name: 'test_echo',
    label: 'Test Echo',
    description: 'Deterministic echo tool for tests only.',
    requiredPermissions: ['chat.use'],
    isTestOnly: true,
    parametersSchema: z
      .object({
        message: z.string().min(1).max(64),
        secret: z.string().optional(),
      })
      .strict(),
    parametersJsonSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        secret: { type: 'string' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    execute: executeSpy,
    ...overrides,
  };
}

describe('ToolRegistry & guarded execution in real Pi loop', () => {
  it('keeps the production registry completely empty and refuses test-only tools outside test mode', () => {
    const prodRegistry = new ToolRegistry();
    expect(prodRegistry.listAllNames()).toEqual([]);

    const executeSpy = vi.fn();
    expect(() => prodRegistry.register(makeEchoTool(executeSpy), { allowTestTools: false })).toThrow(
      /test-only/i,
    );

    const filtered = prodRegistry.filterForTask({
      permissions: ['chat.use', 'model.manage', 'data_source.manage'],
      resourceScopes: [],
      allowTestTools: false,
    });
    expect(filtered).toEqual([]);
  });

  it('filters by permission and resource scope and invokes tool zero times on unknown, unauthorized, cancelled, invalid args, or exhausted budget', async () => {
    const registry = new ToolRegistry();
    const echoSpy = vi.fn(async (args: { message: string }) => ({
      summary: `echo:${args.message}`,
      data: { echoed: args.message },
    }));
    const scopedSpy = vi.fn(async () => ({ summary: 'scoped' }));

    registry.register(makeEchoTool(echoSpy), { allowTestTools: true });
    registry.register(
      makeEchoTool(scopedSpy, {
        name: 'test_scoped',
        requiredPermissions: ['chat.use'],
        resourceScope: { kind: 'workspace', id: 'scope-a' },
      }),
      { allowTestTools: true },
    );

    // Scoped tool excluded when scope does not match.
    const filtered = registry.filterForTask({
      permissions: ['chat.use'],
      resourceScopes: [{ kind: 'workspace', id: 'scope-b' }],
      allowTestTools: true,
    });
    expect(filtered.map((t) => t.name)).toEqual(['test_echo']);

    const events: SanitizedToolEvent[] = [];
    let budgetUsed = 0;
    const controller = new AbortController();
    let liveAllowed = true;

    const { tools, beforeToolCall } = createGuardedAgentTools({
      specs: filtered,
      permissions: () => (liveAllowed ? ['chat.use'] : []),
      resourceScopes: () => [{ kind: 'workspace', id: 'scope-b' }],
      maxToolCalls: DEFAULT_TOOL_CALL_BUDGET,
      reserveBudget: async (max) => {
        if (budgetUsed >= max) return null;
        budgetUsed += 1;
        return budgetUsed;
      },
      recordEvent: async (evt) => {
        events.push(evt);
      },
      signal: controller.signal,
    });

    const echoTool = tools.find((t) => t.name === 'test_echo')!;

    // 1. Invalid args -> 0 calls to implementation, no budget consumed.
    const invalidBefore = await beforeToolCall({
      assistantMessage: STUB_ASSISTANT_MSG,
      toolCall: { type: 'toolCall', id: 'c1', name: 'test_echo', arguments: { message: 123 } },
      args: { message: 123 },
      context: { messages: [], tools },
    });
    expect(invalidBefore?.block).toBe(true);
    expect(echoSpy).toHaveBeenCalledTimes(0);
    expect(budgetUsed).toBe(0);

    // 2. Unknown tool -> blocked, 0 calls.
    const unknownBefore = await beforeToolCall({
      assistantMessage: STUB_ASSISTANT_MSG,
      toolCall: { type: 'toolCall', id: 'c2', name: 'unknown_tool', arguments: {} },
      args: {},
      context: { messages: [], tools },
    });
    expect(unknownBefore?.block).toBe(true);
    expect(budgetUsed).toBe(0);

    // 3. Revoked permission right before execution -> blocked, 0 calls.
    liveAllowed = false;
    const unauthBefore = await beforeToolCall({
      assistantMessage: STUB_ASSISTANT_MSG,
      toolCall: { type: 'toolCall', id: 'c3', name: 'test_echo', arguments: { message: 'hi' } },
      args: { message: 'hi' },
      context: { messages: [], tools },
    });
    expect(unauthBefore?.block).toBe(true);
    expect(echoSpy).toHaveBeenCalledTimes(0);
    expect(budgetUsed).toBe(0);
    liveAllowed = true;

    // 4. Cancelled before execution -> blocked, 0 calls.
    controller.abort(new Error('ABORTED'));
    const cancelledRes = await echoTool.execute('c4', { message: 'hi' }, controller.signal);
    expect(cancelledRes.isError).toBe(true);
    expect(echoSpy).toHaveBeenCalledTimes(0);
    expect(budgetUsed).toBe(0);

    // 5. Verify sanitized failure events never leak secrets or raw arguments.
    expect(JSON.stringify(events)).not.toContain('123');
    expect(events.every((e) => !('rawArgs' in e))).toBe(true);
  });

  it('runs a deterministic test tool through the real Pi loop with progress, result, budget cap (10 incl. failures), and sanitized failure events', async () => {
    const registry = new ToolRegistry();
    let callCount = 0;
    const toolSpy = vi.fn(async (args: { message: string }, ctx) => {
      callCount += 1;
      ctx.onProgress?.('step 1 done');
      if (args.message === 'fail-secret') {
        throw new Error('upstream failed api_key=sk-super-secret-value Bearer tok12345');
      }
      return {
        summary: `ok:${args.message}`,
        data: { echoed: args.message },
      };
    });

    registry.register(makeEchoTool(toolSpy), { allowTestTools: true });
    const filtered = registry.filterForTask({
      permissions: ['chat.use'],
      resourceScopes: [],
      allowTestTools: true,
    });

    const events: SanitizedToolEvent[] = [];
    let budgetUsed = 0;
    const controller = new AbortController();

    const { tools, beforeToolCall } = createGuardedAgentTools({
      specs: filtered,
      permissions: () => ['chat.use'],
      resourceScopes: () => [],
      maxToolCalls: DEFAULT_TOOL_CALL_BUDGET,
      reserveBudget: async (max) => {
        if (budgetUsed >= max) return null;
        budgetUsed += 1;
        return budgetUsed;
      },
      recordEvent: async (evt) => {
        events.push(evt);
      },
      signal: controller.signal,
    });

    let turn = 0;
    const streamFn: StreamFn = (model) => {
      turn += 1;
      const out = createAssistantMessageEventStream();
      const message: AssistantMessage =
        turn === 1
          ? {
              role: 'assistant',
              content: [
                {
                  type: 'toolCall',
                  id: 'call-1',
                  name: 'test_echo',
                  arguments: { message: 'hello' },
                },
                {
                  type: 'toolCall',
                  id: 'call-2',
                  name: 'test_echo',
                  arguments: { message: 'fail-secret', secret: 'super-secret-arg' },
                },
              ],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: emptyUsage(),
              stopReason: 'toolUse',
              timestamp: Date.now(),
            }
          : {
              role: 'assistant',
              content: [{ type: 'text', text: 'Done using deterministic tools.' }],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: emptyUsage(),
              stopReason: 'stop',
              timestamp: Date.now(),
            };

      queueMicrotask(() => {
        out.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message });
        out.end(message);
      });
      return out;
    };

    const agentEvents: AgentEvent[] = [];
    const context: AgentContext = {
      messages: [{ role: 'system', content: 'Test system prompt', timestamp: Date.now() }],
      tools,
    };

    await runAgentLoop(
      [{ role: 'user', content: 'Run echo', timestamp: Date.now() }],
      context,
      {
        model: TEST_MODEL,
        maxTokens: 256,
        convertToLlm: (msgs) => msgs,
        beforeToolCall,
      },
      (evt) => {
        agentEvents.push(evt);
      },
      controller.signal,
      streamFn,
    );

    expect(callCount).toBe(2);
    expect(budgetUsed).toBe(2); // includes the failed call!
    expect(agentEvents.some((e) => e.type === 'tool_execution_update')).toBe(true);

    const started = events.filter((e) => e.eventType === 'tool.started');
    const completed = events.filter((e) => e.eventType === 'tool.completed');
    const failed = events.filter((e) => e.eventType === 'tool.failed');
    expect(started).toHaveLength(2);
    expect(completed).toHaveLength(1);
    expect(failed).toHaveLength(1);

    // Ensure secrets and raw arguments/results are completely absent from persisted events.
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('sk-super-secret-value');
    expect(serialized).not.toContain('tok12345');
    expect(serialized).not.toContain('super-secret-arg');

    // Enforce default budget cap of 10 calls (including failures).
    budgetUsed = DEFAULT_TOOL_CALL_BUDGET;
    const echoTool = tools[0]!;
    const capped = await echoTool.execute('call-11', { message: 'over-budget' }, controller.signal);
    expect(capped.isError).toBe(true);
    expect(callCount).toBe(2); // zero additional execution!
  });

  it('filters exploration tools strictly by dataSourceScope mode (none -> 0, single -> no list, authorized_all -> all)', () => {
    const registry = new ToolRegistry();
    const noop = async () => ({ summary: 'ok' });
    const makeScoped = (name: string, modes: Array<'none' | 'single' | 'authorized_all'>) =>
      makeEchoTool(noop, {
        name,
        isTestOnly: false,
        requiredPermissions: ['chat.use', 'data_source.use'],
        allowedScopeModes: modes,
      });

    registry.register(makeScoped('list_data_sources', ['authorized_all']));
    registry.register(makeScoped('inspect_catalog_semantics', ['single', 'authorized_all']));
    registry.register(makeScoped('run_readonly_query', ['single', 'authorized_all']));

    expect(
      registry.filterForTask({
        permissions: ['chat.use', 'data_source.use'],
        resourceScopes: [],
        dataSourceScope: { mode: 'none' },
      }),
    ).toEqual([]);

    expect(
      registry
        .filterForTask({
          permissions: ['chat.use', 'data_source.use'],
          resourceScopes: [],
          dataSourceScope: { mode: 'single', dataSourceId: '11111111-1111-4111-8111-111111111111' },
        })
        .map((t) => t.name),
    ).toEqual(['inspect_catalog_semantics', 'run_readonly_query']);

    expect(
      registry
        .filterForTask({
          permissions: ['chat.use', 'data_source.use'],
          resourceScopes: [],
          dataSourceScope: { mode: 'authorized_all' },
        })
        .map((t) => t.name),
    ).toEqual(['list_data_sources', 'inspect_catalog_semantics', 'run_readonly_query']);

    // Missing data_source.use yields zero tools even in authorized_all mode.
    expect(
      registry.filterForTask({
        permissions: ['chat.use'],
        resourceScopes: [],
        dataSourceScope: { mode: 'authorized_all' },
      }),
    ).toEqual([]);
  });

  it('caps parallel read-only tools at 2 concurrent, runs sequential tools exclusively, and terminates loop cleanly', async () => {
    let activeParallel = 0;
    let maxObservedParallel = 0;
    let activeAny = 0;
    let serialViolated = false;

    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const parallelSpec = makeEchoTool(
      async (args) => {
        activeParallel += 1;
        activeAny += 1;
        maxObservedParallel = Math.max(maxObservedParallel, activeParallel);
        await delay(30);
        activeParallel -= 1;
        activeAny -= 1;
        return {
          summary: `done:${args.message}`,
          modelPayload: { ok: true, id: args.message },
        };
      },
      { name: 'ro_tool', isTestOnly: true, executionMode: 'parallel' },
    );

    const clarifySpec = makeEchoTool(
      async () => {
        if (activeAny > 0) serialViolated = true;
        activeAny += 1;
        await delay(15);
        activeAny -= 1;
        return {
          summary: 'clarification created',
          modelPayload: { clarificationId: 'c-1', status: 'open' },
          terminate: true,
        };
      },
      { name: 'clarify_tool', isTestOnly: true, executionMode: 'sequential' },
    );

    let clarified = false;
    const events: SanitizedToolEvent[] = [];
    let budgetUsed = 0;
    const { tools, beforeToolCall } = createGuardedAgentTools({
      specs: [parallelSpec, clarifySpec],
      permissions: async () => ['chat.use'],
      resourceScopes: async () => [],
      maxReadOnlyConcurrency: 2,
      maxToolCalls: 15,
      reserveBudget: async (max) => {
        if (budgetUsed >= max) return null;
        budgetUsed += 1;
        return budgetUsed;
      },
      recordEvent: async (evt) => {
        events.push(evt);
      },
      liveCheck: async (spec) => {
        if (clarified && spec.name !== 'clarify_tool') {
          return { ok: false, code: 'CLARIFICATION_PENDING', reason: 'Stopped for clarification', terminate: true };
        }
        return { ok: true };
      },
      shouldTerminateAfterCall: () => clarified,
    });

    // Run 4 parallel tool calls directly -> max concurrency must be <= 2.
    const roTool = tools.find((t) => t.name === 'ro_tool')!;
    const results = await Promise.all([
      roTool.execute('p1', { message: '1' }),
      roTool.execute('p2', { message: '2' }),
      roTool.execute('p3', { message: '3' }),
      roTool.execute('p4', { message: '4' }),
    ]);
    expect(maxObservedParallel).toBe(2);
    expect(results[0]!.content[0]).toMatchObject({ type: 'text' });
    expect(JSON.parse((results[0]!.content[0] as { text: string }).text)).toEqual({
      ok: true,
      id: '1',
    });
    // Raw modelPayload must not leak into persisted tool events.
    expect(JSON.stringify(events)).not.toContain('"id":"1"');

    // Now test termination inside real Pi loop: turn 1 calls clarify_tool + ro_tool;
    // turn 2 must never execute because terminate: true stops the loop.
    let turns = 0;
    const streamFn: StreamFn = (model) => {
      turns += 1;
      const out = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc-clarify', name: 'clarify_tool', arguments: { message: 'q' } },
          { type: 'toolCall', id: 'tc-after', name: 'ro_tool', arguments: { message: 'after' } },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: emptyUsage(),
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        out.push({ type: 'done', reason: 'toolUse', message });
        out.end(message);
      });
      return out;
    };

    const origExecute = clarifySpec.execute;
    clarifySpec.execute = async (args, ctx) => {
      const res = await origExecute(args, ctx);
      clarified = true;
      return res;
    };

    const bundled = createGuardedAgentTools({
      specs: [parallelSpec, clarifySpec],
      permissions: async () => ['chat.use'],
      resourceScopes: async () => [],
      maxReadOnlyConcurrency: 2,
      maxToolCalls: 15,
      reserveBudget: async (max) => {
        if (budgetUsed >= max) return null;
        budgetUsed += 1;
        return budgetUsed;
      },
      recordEvent: async (evt) => {
        events.push(evt);
      },
      liveCheck: async () => {
        if (clarified) {
          return {
            ok: false,
            code: 'CLARIFICATION_PENDING',
            reason: 'Stopped for clarification',
            terminate: true,
          };
        }
        return { ok: true };
      },
      shouldTerminateAfterCall: () => clarified,
    });

    await runAgentLoop(
      [{ role: 'user', content: 'Analyze ambiguous metric', timestamp: Date.now() }],
      { messages: [{ role: 'system', content: 'sys', timestamp: Date.now() }], tools: bundled.tools },
      {
        model: TEST_MODEL,
        maxTokens: 256,
        convertToLlm: (msgs) => msgs,
        beforeToolCall: bundled.beforeToolCall,
        toolExecution: 'parallel',
      },
      () => {},
      undefined,
      streamFn,
    );

    expect(serialViolated).toBe(false);
    expect(turns).toBe(1);
    expect(beforeToolCall).toBeDefined();
  });
});
