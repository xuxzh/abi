import { describe, expect, it } from 'vitest';
import {
  AiSemanticSuggestionPayloadSchema,
  ConfirmSemanticEntriesRequestSchema,
  ConfirmedSemanticCatalogResponseSchema,
  CreateSemanticRelationRequestSchema,
  CreateSemanticTermRequestSchema,
  GenerateSemanticSuggestionsRequestSchema,
  GenerateSemanticSuggestionsResponseSchema,
  SEMANTIC_DRIFT_STATUSES,
  SEMANTIC_ENTRY_STATUSES,
  SEMANTIC_SOURCE_ORIGINS,
  SemanticCatalogManageResponseSchema,
  UpsertSemanticColumnRequestSchema,
  UpsertSemanticTableRequestSchema,
} from './semantics.js';

describe('semantic catalog shared contracts', () => {
  it('exposes canonical status, origin, and drift enums', () => {
    expect(SEMANTIC_ENTRY_STATUSES).toEqual(['draft', 'confirmed']);
    expect(SEMANTIC_SOURCE_ORIGINS).toEqual(['manual', 'ai_suggested', 'demo_seed']);
    expect(SEMANTIC_DRIFT_STATUSES).toEqual(['healthy', 'unapproved_ref', 'drifted_ref']);
  });

  it('validates table and column upsert requests strictly and rejects wildcards', () => {
    expect(
      UpsertSemanticTableRequestSchema.parse({
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        displayName: '订单表',
        description: '客户订单主表',
        aliases: ['order', 'sales_orders'],
        status: 'confirmed',
      }),
    ).toMatchObject({ table: 'orders', status: 'confirmed' });

    expect(
      UpsertSemanticTableRequestSchema.safeParse({
        database: 'abi_demo',
        schema: 'public',
        table: '*',
        displayName: 'Bad',
      }).success,
    ).toBe(false);

    expect(
      UpsertSemanticTableRequestSchema.safeParse({
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        displayName: 'Orders',
        extraField: true,
      }).success,
    ).toBe(false);

    const col = UpsertSemanticColumnRequestSchema.parse({
      database: 'abi_demo',
      schema: 'public',
      table: 'orders',
      column: 'status',
      displayName: '订单状态',
      semanticRole: 'status',
      enumValues: [
        { value: 'completed', label: '已完成' },
        { value: 'cancelled', label: '已取消' },
      ],
    });
    expect(col.enumValues).toHaveLength(2);
  });

  it('validates relation and term/metric requests including referencedColumns', () => {
    const relation = CreateSemanticRelationRequestSchema.parse({
      source: { database: 'abi_demo', schema: 'public', table: 'orders', column: 'customer_id' },
      target: { database: 'abi_demo', schema: 'public', table: 'customers', column: 'id' },
      joinType: 'inner',
      cardinality: 'many_to_one',
      description: '订单关联客户',
    });
    expect(relation.cardinality).toBe('many_to_one');

    const metric = CreateSemanticTermRequestSchema.parse({
      kind: 'metric',
      code: 'valid_sales_amount',
      name: '有效销售额',
      aliases: ['有效成交额'],
      definition: '仅统计已完成订单的总金额，按币种分列汇总',
      filterSql: "orders.status = 'completed'",
      aggregationSql: 'SUM(orders.total_amount)',
      referencedColumns: [
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'status' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'total_amount' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'currency' },
      ],
      unit: 'currency',
      currencyNote: '含 CNY/USD，禁止跨币种混加',
    });
    expect(metric.referencedColumns).toHaveLength(3);

    // Reject wildcard referenced columns
    expect(
      CreateSemanticTermRequestSchema.safeParse({
        kind: 'metric',
        code: 'bad_metric',
        name: 'Bad',
        definition: 'Bad wildcard ref',
        referencedColumns: [
          { database: 'abi_demo', schema: 'public', table: 'orders', column: '*' },
        ],
      }).success,
    ).toBe(false);

    // Reject invalid code format
    expect(
      CreateSemanticTermRequestSchema.safeParse({
        kind: 'term',
        code: 'Bad Code!',
        name: 'Bad',
        definition: 'Bad code',
      }).success,
    ).toBe(false);
  });

  it('validates confirm request and manage/consumer response envelopes', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const dsId = '22222222-2222-4222-8222-222222222222';
    expect(
      ConfirmSemanticEntriesRequestSchema.parse({
        entries: [{ entryType: 'term', id }],
      }).entries,
    ).toHaveLength(1);

    expect(
      ConfirmSemanticEntriesRequestSchema.safeParse({
        entries: [],
      }).success,
    ).toBe(false);

    const manage = SemanticCatalogManageResponseSchema.parse({
      dataSourceId: dsId,
      tables: [],
      columns: [],
      relations: [],
      terms: [],
      warnings: [],
      summary: {
        tableCount: 0,
        columnCount: 0,
        relationCount: 0,
        termCount: 0,
        metricCount: 0,
        draftCount: 0,
        confirmedCount: 0,
        driftedCount: 0,
        unapprovedCount: 0,
      },
    });
    expect(manage.summary.confirmedCount).toBe(0);

    const consumer = ConfirmedSemanticCatalogResponseSchema.parse({
      dataSourceId: dsId,
      tables: [],
      columns: [],
      relations: [],
      terms: [],
      driftWarnings: [
        {
          entryType: 'term',
          entryId: id,
          key: 'valid_sales_amount',
          label: '有效销售额',
          kind: 'metric',
          driftStatus: 'drifted_ref',
          reason: 'referenced_column_missing',
        },
      ],
      summary: {
        tableCount: 0,
        columnCount: 0,
        relationCount: 0,
        termCount: 0,
        metricCount: 0,
        excludedDriftCount: 1,
      },
    });
    expect(consumer.driftWarnings).toHaveLength(1);
    // Consumer warning schema must be strict and disallow raw missing/unapproved refs
    expect(
      ConfirmedSemanticCatalogResponseSchema.safeParse({
        ...consumer,
        driftWarnings: [
          {
            ...consumer.driftWarnings[0],
            unapprovedRefs: [
              { database: 'abi_demo', schema: 'public', table: 'customers', column: 'phone' },
            ],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('validates AI semantic suggestion request, model payload, and response contracts', () => {
    const dsId = '11111111-1111-4111-8111-111111111111';
    const modelId = '22222222-2222-4222-8222-222222222222';
    const usageId = '33333333-3333-4333-8333-333333333333';
    const entryId = '44444444-4444-4444-8444-444444444444';

    const req = GenerateSemanticSuggestionsRequestSchema.parse({
      modelId,
      tables: [{ database: 'abi_demo', schema: 'public', table: 'orders' }],
    });
    expect(req.modelId).toBe(modelId);
    expect(
      GenerateSemanticSuggestionsRequestSchema.safeParse({
        modelId,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      GenerateSemanticSuggestionsRequestSchema.safeParse({
        modelId,
        tables: [{ database: 'abi_demo', schema: 'public', table: '*' }],
      }).success,
    ).toBe(false);

    const payload = AiSemanticSuggestionPayloadSchema.parse({
      tables: [
        {
          database: 'abi_demo',
          schema: 'public',
          table: 'orders',
          displayName: '订单表',
          description: '客户订单主表',
          aliases: ['订单'],
        },
      ],
      columns: [
        {
          database: 'abi_demo',
          schema: 'public',
          table: 'orders',
          column: 'status',
          displayName: '订单状态',
          description: '订单生命周期状态',
          semanticRole: 'status',
          enumValues: [{ value: 'completed', label: '已完成' }],
        },
      ],
      relations: [
        {
          source: { database: 'abi_demo', schema: 'public', table: 'orders', column: 'customer_id' },
          target: { database: 'abi_demo', schema: 'public', table: 'customers', column: 'id' },
          joinType: 'left',
          cardinality: 'many_to_one',
          description: '订单所属客户',
        },
      ],
      terms: [
        {
          kind: 'metric',
          code: 'valid_order_count',
          name: '有效订单数',
          definition: '状态为 completed 的订单数量',
          filterSql: "orders.status = 'completed'",
          aggregationSql: 'COUNT(orders.id)',
          referencedColumns: [
            { database: 'abi_demo', schema: 'public', table: 'orders', column: 'id' },
            { database: 'abi_demo', schema: 'public', table: 'orders', column: 'status' },
          ],
          unit: '单',
        },
      ],
    });
    expect(payload.tables).toHaveLength(1);
    expect(payload.terms[0]?.aliases).toEqual([]);

    const resp = GenerateSemanticSuggestionsResponseSchema.parse({
      dataSourceId: dsId,
      modelId,
      usageId,
      usage: {
        usageAvailable: true,
        inputTokens: 120,
        outputTokens: 250,
        estimatedCost: '0.00120000',
        currency: 'CNY',
      },
      createdCount: 2,
      updatedDraftCount: 1,
      skippedConfirmedCount: 3,
      skippedManualDraftCount: 0,
      rejectedOutOfScopeCount: 1,
      created: { tables: 1, columns: 1, relations: 0, terms: 0 },
      updatedDrafts: { tables: 0, columns: 0, relations: 0, terms: 1 },
      entries: [{ entryType: 'table', id: entryId }],
    });
    expect(resp.createdCount).toBe(2);
    expect(
      GenerateSemanticSuggestionsResponseSchema.safeParse({
        ...resp,
        secret: 'oops',
      }).success,
    ).toBe(false);
  });
});
