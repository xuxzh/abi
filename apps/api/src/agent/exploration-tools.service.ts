import { randomUUID } from 'node:crypto';
import {
  AnalysisBlockSchema,
  CreateAnalysisPresentationInputSchema,
  EXPLORATION_CHART_TYPES,
  EXPLORATION_RESULT_DEFAULT_MAX_ROWS,
  EXPLORATION_RESULT_MAX_ROWS,
  QueryParamsSchema,
  boundExplorationRows,
  collectPresentationResultIds,
  resolveEffectiveColumnEgress,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
  type DataSourceScope,
} from '@abi/shared';
import {
  HttpException,
  Inject,
  Injectable,
  type OnModuleInit,
} from '@nestjs/common';
import { z } from 'zod';
import { escapeLikePattern } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { redactSensitiveText } from '../core/security/redact.js';
import {
  ControlledQueryService,
  computeSqlFingerprint,
  type ControlledQueryExecutionMetadata,
} from '../data/controlled-query.service.js';
import { DataSourceSchemaService, scopeRefKey } from '../data/data-source-schema.service.js';
import { EgressGateService } from '../data/egress-gate.service.js';
import { SemanticCatalogService } from '../data/semantic-catalog.service.js';
import { AuthorizationService, type AuthContext } from '../identity/index.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ExplorationPersistenceService } from './exploration-persistence.service.js';
import {
  ToolRegistry,
  type AgentToolSpec,
  type ToolExecutionContext,
  type ToolExecutionOutput,
  type ToolLiveCheckResult,
} from './tool-runtime.js';

export const EXPLORATION_TOOL_NAMES = [
  'list_data_sources',
  'inspect_catalog_semantics',
  'run_readonly_query',
  'request_clarification',
  'present_analysis',
] as const;

export const EXPLORATION_QUERY_DEFAULT_TIMEOUT_MS = 15_000;
export const EXPLORATION_QUERY_MAX_TIMEOUT_MS = 30_000;

const INTERNAL_TOOL_AUDIT_META: MutationAuditMeta = {
  httpMethod: 'AGENT',
  httpPath: '/agent/exploration-tool',
  ipAddress: null,
  userAgent: null,
};

export const ListDataSourcesArgsSchema = z
  .object({
    search: z.string().trim().max(128).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strict();

export const InspectCatalogSemanticsArgsSchema = z
  .object({
    dataSourceId: z.string().uuid(),
    tables: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
    keyword: z.string().trim().max(128).optional(),
    includeRelations: z.boolean().default(true),
    includeMetrics: z.boolean().default(true),
  })
  .strict();

export const RunReadonlyQueryArgsSchema = z
  .object({
    dataSourceId: z.string().uuid(),
    sql: z.string().trim().min(1).max(32_000),
    params: QueryParamsSchema.optional(),
    purpose: z.string().trim().min(1).max(300),
    intent: z.enum(['aggregate', 'detail']),
    maxRows: z
      .number()
      .int()
      .min(1)
      .max(EXPLORATION_RESULT_MAX_ROWS)
      .default(EXPLORATION_RESULT_DEFAULT_MAX_ROWS),
    timeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(EXPLORATION_QUERY_MAX_TIMEOUT_MS)
      .default(EXPLORATION_QUERY_DEFAULT_TIMEOUT_MS),
  })
  .strict();

export const RequestClarificationArgsSchema = z
  .object({
    question: z.string().trim().min(1).max(500),
    ambiguityTags: z.array(z.string().trim().min(1).max(64)).min(1).max(8),
    options: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(64),
            label: z.string().trim().min(1).max(128),
            description: z.string().trim().max(500).optional(),
          })
          .strict(),
      )
      .max(8)
      .optional(),
    allowFreeText: z.boolean().default(true),
    contextSummary: z.string().trim().max(500).optional(),
  })
  .strict();

interface AuthorizedDataSourceRow {
  id: string;
  name: string;
  dialect: DataSourceDialect;
  egress_policy: DataSourceEgressPolicy;
  status: string;
}

function extractHttpErrorInfo(error: unknown): { errorCode: string; message: string } {
  if (error instanceof HttpException) {
    const resp = error.getResponse();
    if (resp && typeof resp === 'object') {
      const obj = resp as Record<string, unknown>;
      const rawCode =
        typeof obj.errorCode === 'string' && obj.errorCode.trim()
          ? obj.errorCode.trim()
          : `HTTP_${error.getStatus()}`;
      const rawMessage =
        typeof obj.message === 'string' && obj.message.trim()
          ? obj.message.trim()
          : typeof obj.messageKey === 'string' && obj.messageKey.trim()
            ? obj.messageKey.trim()
            : error.message;
      return {
        errorCode: rawCode.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase().slice(0, 64),
        message: rawMessage,
      };
    }
    return {
      errorCode: `HTTP_${error.getStatus()}`,
      message: typeof resp === 'string' ? resp : error.message,
    };
  }
  return {
    errorCode: 'QUERY_FAILED',
    message: error instanceof Error ? error.message : 'Query execution failed',
  };
}

function matchesKeyword(values: Array<string | null | undefined>, keywordLower: string): boolean {
  if (!keywordLower) return true;
  return values.some((v) => typeof v === 'string' && v.toLowerCase().includes(keywordLower));
}

function tableNameMatches(tableName: string, filterSet: ReadonlySet<string> | null): boolean {
  if (!filterSet || filterSet.size === 0) return true;
  return filterSet.has(tableName.toLowerCase());
}

/**
 * Registers and implements the 5 production controlled read-only exploration tools
 * in the singleton `ToolRegistry` (ADR 0005 Q4, Q11, Q12).
 *
 * Every tool is stateless across tasks and receives its per-task runtime context
 * via `ToolExecutionContext.runtime`.
 */
@Injectable()
export class ExplorationToolsService implements OnModuleInit {
  constructor(
    @Inject(ToolRegistry) private readonly toolRegistry: ToolRegistry,
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(DataSourceSchemaService) private readonly schemaService: DataSourceSchemaService,
    @Inject(SemanticCatalogService) private readonly semanticCatalog: SemanticCatalogService,
    @Inject(ControlledQueryService) private readonly controlledQuery: ControlledQueryService,
    @Inject(EgressGateService) private readonly egressGate: EgressGateService,
    @Inject(ExplorationPersistenceService)
    private readonly explorationPersistence: ExplorationPersistenceService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  onModuleInit(): void {
    this.registerToolsInto(this.toolRegistry);
  }

  registerToolsInto(registry: ToolRegistry): void {
    for (const spec of this.buildToolSpecs()) {
      registry.register(spec);
    }
  }

  /**
   * Lists active data source IDs to which the user currently holds a live `use` grant
   * (combining role-based and direct user grants, `revoked_at IS NULL`).
   */
  async listAuthorizedActiveDataSourceIds(userId: string): Promise<string[]> {
    const canUse = await this.authz.hasPermissions(userId, ['chat.use', 'data_source.use']);
    if (!canUse) return [];
    const rows = await this.db.query<{ id: string }>(
      `SELECT DISTINCT ds.id
       FROM abi_data_source ds
       WHERE ds.status = 'active'
         AND EXISTS (
           SELECT 1
           FROM abi_resource_grant rg
           WHERE rg.revoked_at IS NULL
             AND rg.resource_kind = 'data_source'
             AND rg.resource_id = ds.id::text
             AND rg.action = 'use'
             AND (
               (rg.subject_type = 'user' AND rg.subject_id = $1)
               OR (
                 rg.subject_type = 'role'
                 AND EXISTS (
                   SELECT 1 FROM abi_role_member rm
                   WHERE rm.role_id = rg.subject_id AND rm.user_id = $1
                 )
               )
             )
         )
       ORDER BY ds.id ASC`,
      [userId],
    );
    return rows.map((r) => r.id);
  }

  /**
   * Live per-tool-call authorization and data-source scope guard executed by
   * `createGuardedAgentTools` immediately before invoking any exploration tool.
   */
  async verifyLiveToolAccess(input: {
    readonly spec: AgentToolSpec;
    readonly parsedArgs: unknown;
    readonly userId: string;
    readonly username: string;
    readonly taskId: string;
    readonly dataSourceScope: DataSourceScope;
  }): Promise<ToolLiveCheckResult> {
    const scope = input.dataSourceScope;
    if (scope.mode === 'none') {
      await this.recordToolDeniedAudit(input, null, 'exploration_scope_none');
      return { ok: false, code: 'SCOPE_DISABLED', reason: 'Data exploration is not enabled' };
    }

    const canExplore = await this.authz.hasPermissions(input.userId, [
      'chat.use',
      'data_source.use',
    ]);
    if (!canExplore) {
      await this.recordToolDeniedAudit(input, null, 'missing_function_permission');
      return { ok: false, code: 'TOOL_UNAUTHORIZED', reason: 'Data exploration permission revoked' };
    }

    if (input.spec.name === 'list_data_sources') {
      if (scope.mode !== 'authorized_all') {
        await this.recordToolDeniedAudit(input, null, 'list_data_sources_not_allowed_in_scope');
        return {
          ok: false,
          code: 'SCOPE_VIOLATION',
          reason: 'list_data_sources is only allowed in authorized_all scope',
        };
      }
      return { ok: true };
    }

    const targetIds = this.extractTargetDataSourceIds(input.spec.name, input.parsedArgs, scope);
    if (targetIds === null) {
      return { ok: true };
    }

    const effectiveTargetIds = new Set<string>(targetIds);
    if (
      input.spec.name === 'present_analysis' &&
      input.parsedArgs &&
      typeof input.parsedArgs === 'object'
    ) {
      const blocksRaw = (input.parsedArgs as { blocks?: unknown }).blocks;
      if (Array.isArray(blocksRaw)) {
        const parsedBlocks = blocksRaw
          .map((block) => AnalysisBlockSchema.safeParse(block))
          .filter((res) => res.success)
          .map((res) => res.data);
        const resultIds = collectPresentationResultIds(parsedBlocks);
        if (resultIds.length > 0) {
          const resultRows = await this.db.query<{ id: string; data_source_id: string | null }>(
            `SELECT id, data_source_id
             FROM abi_exploration_query_result
             WHERE id = ANY($1::uuid[])
               AND owner_user_id = $2`,
            [resultIds, input.userId],
          );
          for (const row of resultRows) {
            if (!row.data_source_id) {
              await this.recordToolDeniedAudit(input, null, 'presentation_result_source_deleted');
              return {
                ok: false,
                code: 'DATA_SOURCE_INACTIVE',
                reason: 'Data source for a referenced result is no longer available',
              };
            }
            effectiveTargetIds.add(row.data_source_id);
          }
        }
      }
    }

    if (effectiveTargetIds.size === 0 && scope.mode === 'single') {
      return this.verifySingleDataSourceAccess(input, scope.dataSourceId);
    }

    for (const dsId of effectiveTargetIds) {
      if (scope.mode === 'single' && dsId !== scope.dataSourceId) {
        await this.recordToolDeniedAudit(input, dsId, 'out_of_single_data_source_scope');
        return {
          ok: false,
          code: 'SCOPE_VIOLATION',
          reason: 'Target data source is outside the active single-source scope',
        };
      }
      const check = await this.verifySingleDataSourceAccess(input, dsId);
      if (!check.ok) {
        return check;
      }
    }

    return { ok: true };
  }

  private extractTargetDataSourceIds(
    toolName: string,
    parsedArgs: unknown,
    scope: DataSourceScope,
  ): string[] | null {
    if (!parsedArgs || typeof parsedArgs !== 'object') {
      return scope.mode === 'single' ? [scope.dataSourceId] : null;
    }
    const obj = parsedArgs as Record<string, unknown>;
    if (toolName === 'inspect_catalog_semantics' || toolName === 'run_readonly_query') {
      return typeof obj.dataSourceId === 'string' ? [obj.dataSourceId] : [];
    }
    if (toolName === 'present_analysis') {
      const disclosures = obj.disclosures as { dataSourceIds?: unknown } | undefined;
      if (disclosures && Array.isArray(disclosures.dataSourceIds)) {
        return disclosures.dataSourceIds.filter((id): id is string => typeof id === 'string');
      }
      return scope.mode === 'single' ? [scope.dataSourceId] : [];
    }
    if (toolName === 'request_clarification') {
      return scope.mode === 'single' ? [scope.dataSourceId] : null;
    }
    return null;
  }

  private async verifySingleDataSourceAccess(
    input: {
      readonly spec: AgentToolSpec;
      readonly userId: string;
      readonly username: string;
      readonly taskId: string;
    },
    dataSourceId: string,
  ): Promise<ToolLiveCheckResult> {
    const hasGrant = await this.authz.hasResourceAccess({
      userId: input.userId,
      requiredPermission: 'data_source.use',
      resourceKind: 'data_source',
      resourceId: dataSourceId,
      action: 'use',
    });
    if (!hasGrant) {
      await this.recordToolDeniedAudit(input, dataSourceId, 'data_source_use_revoked');
      return {
        ok: false,
        code: 'DATA_SOURCE_ACCESS_REVOKED',
        reason: 'Access to the requested data source is revoked or denied',
      };
    }

    const rows = await this.db.query<{ status: string }>(
      `SELECT status FROM abi_data_source WHERE id = $1 LIMIT 1`,
      [dataSourceId],
    );
    const ds = rows[0];
    if (!ds || ds.status !== 'active') {
      await this.recordToolDeniedAudit(input, dataSourceId, 'data_source_inactive');
      return {
        ok: false,
        code: 'DATA_SOURCE_INACTIVE',
        reason: 'Requested data source is inactive or unavailable',
      };
    }

    return { ok: true };
  }

  private async recordToolDeniedAudit(
    input: {
      readonly spec: AgentToolSpec;
      readonly userId: string;
      readonly username: string;
      readonly taskId: string;
    },
    dataSourceId: string | null,
    reason: string,
  ): Promise<void> {
    await this.audit.recordOperationBestEffort({
      actorUserId: input.userId,
      actorUsername: input.username,
      action: 'agent.tool_denied',
      resourceKind: dataSourceId ? 'data_source' : 'task',
      resourceId: dataSourceId ?? input.taskId,
      outcome: 'denied',
      httpMethod: INTERNAL_TOOL_AUDIT_META.httpMethod,
      httpPath: INTERNAL_TOOL_AUDIT_META.httpPath,
      detail: {
        taskId: input.taskId,
        toolName: input.spec.name,
        dataSourceId,
        reason,
      },
    });
  }

  buildToolSpecs(): AgentToolSpec[] {
    return [
      this.buildListDataSourcesSpec(),
      this.buildInspectCatalogSemanticsSpec(),
      this.buildRunReadonlyQuerySpec(),
      this.buildRequestClarificationSpec(),
      this.buildPresentAnalysisSpec(),
    ];
  }

  private requireRuntime(ctx: ToolExecutionContext) {
    if (!ctx.runtime) {
      throw new Error('TOOL_RUNTIME_MISSING');
    }
    return ctx.runtime;
  }

  private buildListDataSourcesSpec(): AgentToolSpec<z.infer<typeof ListDataSourcesArgsSchema>> {
    return {
      name: 'list_data_sources',
      label: 'List Authorized Data Sources',
      description:
        'List active data sources the current user is authorized to explore, including egress policy and confirmed semantic summary counts.',
      requiredPermissions: ['chat.use', 'data_source.use'],
      allowedScopeModes: ['authorized_all'],
      executionMode: 'parallel',
      parametersSchema: ListDataSourcesArgsSchema,
      parametersJsonSchema: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Optional case-insensitive name filter.' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum results (1-50).' },
        },
        additionalProperties: false,
      },
      execute: async (args, ctx): Promise<ToolExecutionOutput> => {
        const runtime = this.requireRuntime(ctx);
        const searchPattern = args.search
          ? `%${escapeLikePattern(args.search.toLowerCase())}%`
          : null;
        const rows = await this.db.query<AuthorizedDataSourceRow>(
          `SELECT ds.id, ds.name, ds.dialect, ds.egress_policy, ds.status
           FROM abi_data_source ds
           WHERE ds.status = 'active'
             AND ($2::text IS NULL OR LOWER(ds.name) LIKE $2 ESCAPE '\\')
             AND EXISTS (
               SELECT 1
               FROM abi_resource_grant rg
               WHERE rg.revoked_at IS NULL
                 AND rg.resource_kind = 'data_source'
                 AND rg.resource_id = ds.id::text
                 AND rg.action = 'use'
                 AND (
                   (rg.subject_type = 'user' AND rg.subject_id = $1)
                   OR (
                     rg.subject_type = 'role'
                     AND EXISTS (
                       SELECT 1 FROM abi_role_member rm
                       WHERE rm.role_id = rg.subject_id AND rm.user_id = $1
                     )
                   )
                 )
             )
           ORDER BY ds.name ASC, ds.id ASC
           LIMIT $3`,
          [runtime.ownerUserId, searchPattern, args.limit],
        );

        const dataSources = await Promise.all(
          rows.map(async (ds) => {
            const sem = await this.semanticCatalog.loadConfirmedSemanticCatalog(ds.id);
            const confirmedSemanticCount =
              sem.summary.tableCount +
              sem.summary.columnCount +
              sem.summary.relationCount +
              sem.summary.termCount +
              sem.summary.metricCount;
            return {
              id: ds.id,
              name: ds.name,
              dialect: ds.dialect,
              egressPolicy: ds.egress_policy,
              confirmedSemanticCount,
              hasDriftWarning: sem.driftWarnings.length > 0 || sem.summary.excludedDriftCount > 0,
            };
          }),
        );

        return {
          summary: `Listed ${dataSources.length} authorized data source(s).`,
          modelPayload: {
            dataSources,
            total: dataSources.length,
          },
        };
      },
    };
  }

  private buildInspectCatalogSemanticsSpec(): AgentToolSpec<
    z.infer<typeof InspectCatalogSemanticsArgsSchema>
  > {
    return {
      name: 'inspect_catalog_semantics',
      label: 'Inspect Approved Catalog & Confirmed Semantics',
      description:
        'Inspect approved tables/columns, effective column egress modes, confirmed business semantics, relations, metric definitions, and redacted drift warnings for a single authorized data source.',
      requiredPermissions: ['chat.use', 'data_source.use'],
      allowedScopeModes: ['single', 'authorized_all'],
      executionMode: 'parallel',
      parametersSchema: InspectCatalogSemanticsArgsSchema,
      parametersJsonSchema: {
        type: 'object',
        properties: {
          dataSourceId: { type: 'string', format: 'uuid' },
          tables: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 20,
            description: 'Optional table names to filter.',
          },
          keyword: { type: 'string', description: 'Optional case-insensitive keyword filter.' },
          includeRelations: { type: 'boolean', description: 'Include confirmed relations (default true).' },
          includeMetrics: { type: 'boolean', description: 'Include confirmed terms/metrics (default true).' },
        },
        required: ['dataSourceId'],
        additionalProperties: false,
      },
      execute: async (args, ctx): Promise<ToolExecutionOutput> => {
        this.requireRuntime(ctx);
        const [catalog, semantics] = await Promise.all([
          this.schemaService.loadApprovedActiveCatalog(args.dataSourceId),
          this.semanticCatalog.loadConfirmedSemanticCatalog(args.dataSourceId),
        ]);

        const filterSet =
          args.tables && args.tables.length > 0
            ? new Set(args.tables.map((t) => t.toLowerCase()))
            : null;
        const keywordLower = (args.keyword ?? '').toLowerCase();

        const egressByRef = new Map(
          catalog.activeEntries.map((entry) => [
            scopeRefKey(entry),
            resolveEffectiveColumnEgress(catalog.egressPolicy, entry.egressMode, entry.maskingRule),
          ]),
        );

        const semanticTableByKey = new Map(
          semantics.tables.map((t) => [`${t.database}.${t.schema}.${t.table}`, t]),
        );
        const semanticColumnByKey = new Map(
          semantics.columns.map((c) => [`${c.database}.${c.schema}.${c.table}.${c.column}`, c]),
        );

        const tables = catalog.tables
          .filter((table) => tableNameMatches(table.name, filterSet))
          .map((table) => {
            const semTable = semanticTableByKey.get(`${table.database}.${table.schema}.${table.name}`);
            const columns = table.columns
              .map((col) => {
                const ref = {
                  database: table.database,
                  schema: table.schema,
                  table: table.name,
                  column: col.name,
                };
                const eff = egressByRef.get(scopeRefKey(ref)) ?? {
                  effectiveMode: catalog.egressPolicy === 'metadata_only' ? 'block_egress' : 'inherit',
                  maskingRule: null,
                };
                const semCol = semanticColumnByKey.get(
                  `${table.database}.${table.schema}.${table.name}.${col.name}`,
                );
                return {
                  name: col.name,
                  logicalType: col.logicalType,
                  nullable: col.nullable,
                  ...(col.comment ? { comment: col.comment } : {}),
                  egressMode: eff.effectiveMode,
                  ...(eff.maskingRule ? { maskingRule: eff.maskingRule } : {}),
                  ...(semCol
                    ? {
                        displayName: semCol.displayName,
                        description: semCol.description,
                        aliases: semCol.aliases,
                        semanticRole: semCol.semanticRole,
                        unit: semCol.unit,
                        enumValues: semCol.enumValues,
                      }
                    : {}),
                };
              })
              .filter(
                (col) =>
                  !keywordLower ||
                  matchesKeyword(
                    [
                      table.name,
                      semTable?.displayName,
                      semTable?.description,
                      ...(semTable?.aliases ?? []),
                      col.name,
                      col.displayName,
                      col.description,
                      ...(col.aliases ?? []),
                    ],
                    keywordLower,
                  ),
              );

            if (columns.length === 0 && keywordLower) {
              return null;
            }
            return {
              database: table.database,
              schema: table.schema,
              table: table.name,
              type: table.type,
              ...(semTable
                ? {
                    displayName: semTable.displayName,
                    description: semTable.description,
                    aliases: semTable.aliases,
                  }
                : {}),
              columns,
            };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);

        const relations = args.includeRelations
          ? semantics.relations.filter(
              (rel) =>
                (tableNameMatches(rel.source.table, filterSet) ||
                  tableNameMatches(rel.target.table, filterSet)) &&
                matchesKeyword(
                  [rel.source.table, rel.target.table, rel.description],
                  keywordLower,
                ),
            )
          : [];

        const terms = args.includeMetrics
          ? semantics.terms.filter((term) =>
              matchesKeyword(
                [term.code, term.name, term.definition, term.currencyNote, ...term.aliases],
                keywordLower,
              ),
            )
          : [];

        return {
          summary: `Inspected ${tables.length} approved table(s) and ${terms.length} confirmed term(s)/metric(s).`,
          modelPayload: {
            dataSourceId: catalog.dataSourceId,
            name: catalog.name,
            dialect: catalog.dialect,
            database: catalog.database,
            egressPolicy: catalog.egressPolicy,
            syncedAt: catalog.syncedAt,
            tables,
            relations,
            terms,
            driftWarnings: semantics.driftWarnings,
            excludedDriftCount: semantics.summary.excludedDriftCount,
          },
        };
      },
    };
  }

  private buildRunReadonlyQuerySpec(): AgentToolSpec<z.infer<typeof RunReadonlyQueryArgsSchema>> {
    return {
      name: 'run_readonly_query',
      label: 'Run Controlled Read-Only Query',
      description:
        'Execute a single-source read-only SQL query using explicit approved column names (never SELECT *). Results are saved for the user under resultId and gated by the data source Egress Policy before returning to the model.',
      requiredPermissions: ['chat.use', 'data_source.use'],
      allowedScopeModes: ['single', 'authorized_all'],
      executionMode: 'parallel',
      parametersSchema: RunReadonlyQueryArgsSchema,
      parametersJsonSchema: {
        type: 'object',
        properties: {
          dataSourceId: { type: 'string', format: 'uuid' },
          sql: { type: 'string', description: 'Read-only SQL using explicit approved column names.' },
          params: {
            type: 'object',
            description: 'Optional named SQL parameters.',
            additionalProperties: true,
          },
          purpose: { type: 'string', description: 'Short explanation of what this query measures.' },
          intent: { type: 'string', enum: ['aggregate', 'detail'] },
          maxRows: {
            type: 'integer',
            minimum: 1,
            maximum: EXPLORATION_RESULT_MAX_ROWS,
            description: 'User-side row limit (default 500, max 2000).',
          },
          timeoutMs: {
            type: 'integer',
            minimum: 1000,
            maximum: EXPLORATION_QUERY_MAX_TIMEOUT_MS,
            description: 'Query timeout in ms (default 15000, max 30000).',
          },
        },
        required: ['dataSourceId', 'sql', 'purpose', 'intent'],
        additionalProperties: false,
      },
      execute: async (args, ctx): Promise<ToolExecutionOutput> => {
        const runtime = this.requireRuntime(ctx);
        const actor: AuthContext = {
          userId: runtime.ownerUserId,
          sessionId: runtime.taskId,
          tokenFamilyId: runtime.taskId,
          username: runtime.ownerUsername,
          displayName: runtime.ownerUsername,
          email: null,
          status: 'active',
          locale: null,
          roles: [],
          permissions: ['chat.use', 'data_source.use'],
        };

        let capturedMeta: ControlledQueryExecutionMetadata | null = null;
        const sqlFingerprint = computeSqlFingerprint(args.sql);

        try {
          const queryRes = await this.controlledQuery.executeQuery(
            args.dataSourceId,
            {
              sql: args.sql,
              ...(args.params ? { params: args.params } : {}),
              maxRows: Math.min(args.maxRows, EXPLORATION_RESULT_MAX_ROWS),
              timeoutMs: Math.min(args.timeoutMs, EXPLORATION_QUERY_MAX_TIMEOUT_MS),
            },
            actor,
            INTERNAL_TOOL_AUDIT_META,
            ctx.signal,
            {
              channel: 'agent_explore',
              onExecutionMetadata: (meta) => {
                capturedMeta = meta;
              },
            },
          );

          const meta = capturedMeta!;
          const bounded = boundExplorationRows(queryRes.rows, queryRes.truncated);
          const resultId = randomUUID();

          const evaluation = await this.egressGate.gateAndAudit({
            resultId,
            dataSourceId: args.dataSourceId,
            sql: args.sql,
            sqlFingerprint: meta.sqlFingerprint,
            referencedColumns: meta.referencedColumns,
            columns: queryRes.columns,
            rows: bounded.rows,
            truncated: bounded.truncated,
            durationMs: queryRes.durationMs,
            taskSalt: runtime.taskSalt,
            actorUserId: runtime.ownerUserId,
            actorUsername: runtime.ownerUsername,
            taskId: runtime.taskId,
            modelId: runtime.modelId,
            providerId: runtime.providerId,
            auditMeta: INTERNAL_TOOL_AUDIT_META,
          });

          const saved = await this.explorationPersistence.saveQueryResult({
            id: resultId,
            conversationId: runtime.conversationId,
            taskId: runtime.taskId,
            ownerUserId: runtime.ownerUserId,
            dataSourceId: args.dataSourceId,
            dataSourceName: meta.dataSourceName,
            dialect: queryRes.dialect,
            sqlText: args.sql,
            sqlFingerprint: meta.sqlFingerprint,
            paramNames: meta.paramNames,
            referencedColumns: meta.referencedColumns,
            columns: queryRes.columns,
            rows: bounded.rows,
            sourceTruncated: queryRes.truncated,
            durationMs: queryRes.durationMs,
            egressPolicyApplied: evaluation.egressPolicy,
            egressDecision: evaluation.egressDecision,
            egressModesApplied: evaluation.egressModesApplied,
          });

          await runtime.onQueryExecuted?.({
            resultId: saved.id,
            dataSourceId: args.dataSourceId,
            rowCount: saved.rowCount,
            truncated: saved.truncated,
            durationMs: queryRes.durationMs,
            egressPolicy: evaluation.egressPolicy,
            egressDecision: evaluation.egressDecision,
            sqlFingerprint: meta.sqlFingerprint,
          });

          return {
            summary: `Executed read-only query (${saved.rowCount} row(s), decision=${evaluation.egressDecision}).`,
            modelPayload: evaluation.payload,
          };
        } catch (error) {
          const { errorCode, message } = extractHttpErrorInfo(error);
          // Fail-closed: if metadata wasn't captured (e.g. unauthorized source), assume metadata_only
          // so zero raw database details or existence clues can leak to the model.
          const policyForSanitize: DataSourceEgressPolicy =
            capturedMeta !== null ? (capturedMeta as ControlledQueryExecutionMetadata).egressPolicy : 'metadata_only';

          const sanitized = await this.egressGate.sanitizeErrorAndAudit({
            dataSourceId: args.dataSourceId,
            dataSourcePolicy: policyForSanitize,
            errorCode,
            rawMessage: redactSensitiveText(message),
            sqlFingerprint,
            actorUserId: runtime.ownerUserId,
            actorUsername: runtime.ownerUsername,
            taskId: runtime.taskId,
            modelId: runtime.modelId,
            providerId: runtime.providerId,
            auditMeta: INTERNAL_TOOL_AUDIT_META,
          });

          return {
            summary: `Query rejected (${sanitized.errorCode}).`,
            modelPayload: sanitized,
            isError: true,
            errorCode: sanitized.errorCode,
          };
        }
      },
    };
  }

  private buildRequestClarificationSpec(): AgentToolSpec<
    z.infer<typeof RequestClarificationArgsSchema>
  > {
    return {
      name: 'request_clarification',
      label: 'Request Clarification',
      description:
        'Persist a structured clarification question when a key business metric, time range, currency, or data source is ambiguous, and end the current turn cleanly before running speculative queries.',
      requiredPermissions: ['chat.use', 'data_source.use'],
      allowedScopeModes: ['single', 'authorized_all'],
      executionMode: 'sequential',
      parametersSchema: RequestClarificationArgsSchema,
      parametersJsonSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', minLength: 1, maxLength: 500 },
          ambiguityTags: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 8,
          },
          options: {
            type: 'array',
            maxItems: 8,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                description: { type: 'string' },
              },
              required: ['id', 'label'],
              additionalProperties: false,
            },
          },
          allowFreeText: { type: 'boolean' },
          contextSummary: { type: 'string', maxLength: 500 },
        },
        required: ['question', 'ambiguityTags'],
        additionalProperties: false,
      },
      execute: async (args, ctx): Promise<ToolExecutionOutput> => {
        const runtime = this.requireRuntime(ctx);
        const created = await this.explorationPersistence.createClarification({
          conversationId: runtime.conversationId,
          taskId: runtime.taskId,
          ownerUserId: runtime.ownerUserId,
          question: args.question,
          ambiguityTags: args.ambiguityTags,
          options: args.options,
          allowFreeText: args.allowFreeText,
          contextSummary: args.contextSummary ?? null,
        });
        await runtime.onClarificationRequested?.(created.id, {
          clarificationId: created.id,
          question: created.question,
          ambiguityTags: created.ambiguityTags,
          options: created.options,
          allowFreeText: created.allowFreeText,
        });

        return {
          summary: 'Clarification requested; awaiting user response.',
          modelPayload: {
            clarificationId: created.id,
            status: created.status,
          },
          terminate: true,
        };
      },
    };
  }

  private buildPresentAnalysisSpec(): AgentToolSpec<
    z.infer<typeof CreateAnalysisPresentationInputSchema>
  > {
    return {
      name: 'present_analysis',
      label: 'Present Analysis',
      description:
        'Persist a declarative S11 AnalysisPresentation binding kpi_cards, table, and whitelisted chart blocks (line, bar, area, pie, scatter) to executed server-side resultIds and explicit column names.',
      requiredPermissions: ['chat.use', 'data_source.use'],
      allowedScopeModes: ['single', 'authorized_all'],
      executionMode: 'sequential',
      parametersSchema: CreateAnalysisPresentationInputSchema,
      parametersJsonSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 200 },
          periodLabel: { type: ['string', 'null'] },
          caveats: { type: 'array', items: { type: 'string' }, maxItems: 20 },
          disclosures: {
            type: 'object',
            properties: {
              dataSourceIds: { type: 'array', items: { type: 'string', format: 'uuid' }, minItems: 1 },
              appliedMetricCodes: { type: 'array', items: { type: 'string' } },
              notes: { type: 'string' },
            },
            required: ['dataSourceIds'],
            additionalProperties: false,
          },
          blocks: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            description: `S11 blocks (kpi_cards, table, chart with chartType in ${EXPLORATION_CHART_TYPES.join('/')}). Every block must reference a task-owned resultId and explicit column names.`,
            items: { type: 'object' },
          },
        },
        required: ['title', 'disclosures', 'blocks'],
        additionalProperties: false,
      },
      execute: async (args, ctx): Promise<ToolExecutionOutput> => {
        const runtime = this.requireRuntime(ctx);
        try {
          const saved = await this.explorationPersistence.savePresentation({
            conversationId: runtime.conversationId,
            taskId: runtime.taskId,
            ownerUserId: runtime.ownerUserId,
            scope: runtime.dataSourceScope,
            input: args,
          });
          await runtime.onPresentationReady?.({
            presentationId: saved.id,
            title: saved.title,
            blockTypes: saved.blocks.map((block) => block.type),
            blockCount: saved.blocks.length,
          });
          return {
            summary: `Saved presentation (${saved.blocks.length} block(s)).`,
            modelPayload: {
              presentationId: saved.id,
              blockCount: saved.blocks.length,
              validatedResultIds: saved.validatedResultIds,
            },
          };
        } catch (error) {
          const { errorCode, message } = extractHttpErrorInfo(error);
          return {
            summary: `Presentation rejected (${errorCode}).`,
            modelPayload: { errorCode, message: redactSensitiveText(message) },
            isError: true,
            errorCode,
          };
        }
      },
    };
  }
}
