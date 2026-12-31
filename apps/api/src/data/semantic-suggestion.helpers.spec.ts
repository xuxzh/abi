import type { SemanticCatalogManageResponse } from '@abi/shared';
import { describe, expect, it } from 'vitest';
import {
  buildSemanticSuggestionPrompts,
  parseAndValidateSemanticSuggestionOutput,
  type ApprovedTableMetadata,
} from './semantic-suggestion.helpers.js';

const DS_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-12-31T15:00:00.000Z';

const APPROVED_TABLES: ApprovedTableMetadata[] = [
  {
    database: 'abi_demo',
    schema: 'public',
    table: 'customers',
    columns: [
      { column: 'id', logicalType: 'integer' },
      { column: 'name', logicalType: 'string' },
    ],
  },
  {
    database: 'abi_demo',
    schema: 'public',
    table: 'orders',
    columns: [
      { column: 'id', logicalType: 'integer' },
      { column: 'customer_id', logicalType: 'integer' },
      { column: 'status', logicalType: 'string' },
      { column: 'total_amount', logicalType: 'decimal' },
      { column: 'currency', logicalType: 'string' },
    ],
  },
];

function makeManageCatalog(): SemanticCatalogManageResponse {
  return {
    dataSourceId: DS_ID,
    tables: [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        displayName: '订单表',
        description: '已确认订单表说明',
        aliases: ['订单'],
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
        driftStatus: 'healthy',
      },
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'customers',
        displayName: '未确认草稿表',
        description: 'DRAFT_SECRET_SHOULD_NOT_LEAK',
        aliases: ['草稿别名'],
        status: 'draft',
        sourceOrigin: 'manual',
        confirmedBy: null,
        confirmedAt: null,
        createdAt: NOW,
        updatedAt: NOW,
        driftStatus: 'healthy',
      },
    ],
    columns: [
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'customers',
        column: 'phone',
        displayName: '手机号',
        description: 'UNAPPROVED_PHONE_SHOULD_NOT_LEAK',
        aliases: [],
        semanticRole: 'attribute',
        unit: null,
        enumValues: [],
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
        driftStatus: 'unapproved_ref',
        unapprovedRefs: [
          { database: 'abi_demo', schema: 'public', table: 'customers', column: 'phone' },
        ],
      },
    ],
    relations: [],
    terms: [
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        dataSourceId: DS_ID,
        kind: 'metric',
        code: 'valid_sales',
        name: '有效销售额',
        aliases: ['净销售额'],
        definition: '已完成订单金额汇总',
        filterSql: "orders.status = 'completed'",
        aggregationSql: 'SUM(orders.total_amount)',
        referencedColumns: [
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'status' },
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'total_amount' },
        ],
        unit: null,
        currencyNote: '按币种分列',
        status: 'confirmed',
        sourceOrigin: 'demo_seed',
        confirmedBy: USER_ID,
        confirmedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
        driftStatus: 'healthy',
      },
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
        dataSourceId: DS_ID,
        kind: 'term',
        code: 'leaked_phone_term',
        name: '敏感术语',
        aliases: [],
        definition: '不应该外发的未批准引用术语',
        filterSql: 'customers.phone IS NOT NULL',
        aggregationSql: null,
        referencedColumns: [
          { database: 'abi_demo', schema: 'public', table: 'customers', column: 'phone' },
        ],
        unit: null,
        currencyNote: null,
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
        driftStatus: 'unapproved_ref',
      },
    ],
    warnings: [],
    summary: {
      tableCount: 2,
      columnCount: 1,
      relationCount: 0,
      termCount: 1,
      metricCount: 1,
      draftCount: 1,
      confirmedCount: 3,
      driftedCount: 0,
      unapprovedCount: 2,
    },
  };
}

describe('semantic suggestion helpers', () => {
  it('builds outbound prompt with only approved scope metadata and healthy confirmed semantics', () => {
    const { systemPrompt, userPrompt } = buildSemanticSuggestionPrompts({
      dialect: 'postgresql',
      approvedTables: APPROVED_TABLES,
      existingCatalog: makeManageCatalog(),
    });

    const combined = `${systemPrompt}\n${userPrompt}`;
    // Approved tables & columns + logical types are present
    expect(combined).toContain('customers');
    expect(combined).toContain('orders');
    expect(combined).toContain('total_amount');
    expect(combined).toContain('decimal');
    // Healthy confirmed semantics are present
    expect(combined).toContain('已确认订单表说明');
    expect(combined).toContain('有效销售额');
    // Draft entries, unapproved columns, and drifted/unapproved-ref semantics MUST NOT appear
    expect(combined).not.toContain('DRAFT_SECRET_SHOULD_NOT_LEAK');
    expect(combined).not.toContain('UNAPPROVED_PHONE_SHOULD_NOT_LEAK');
    expect(combined).not.toContain('leaked_phone_term');
    expect(combined).not.toContain('phone');
    expect(combined).not.toContain('email');
    expect(combined).not.toContain('address');
  });

  it('parses fenced JSON, rejects out-of-scope references, and deduplicates batch entries', () => {
    const raw = `Here are the suggestions:
\`\`\`json
{
  "tables": [
    { "database": "abi_demo", "schema": "public", "table": "customers", "displayName": "客户", "description": "客户主表" },
    { "database": "abi_demo", "schema": "public", "table": "customers", "displayName": "客户重复", "description": "dup" },
    { "database": "abi_demo", "schema": "public", "table": "secret_payroll", "displayName": "薪资", "description": "out of scope" }
  ],
  "columns": [
    { "database": "abi_demo", "schema": "public", "table": "orders", "column": "status", "displayName": "订单状态", "description": "状态", "semanticRole": "status" },
    { "database": "abi_demo", "schema": "public", "table": "customers", "column": "phone", "displayName": "手机号", "description": "unapproved" }
  ],
  "relations": [
    {
      "source": { "database": "abi_demo", "schema": "public", "table": "orders", "column": "customer_id" },
      "target": { "database": "abi_demo", "schema": "public", "table": "customers", "column": "id" },
      "joinType": "left",
      "cardinality": "many_to_one",
      "description": "订单归属客户"
    },
    {
      "source": { "database": "abi_demo", "schema": "public", "table": "orders", "column": "customer_id" },
      "target": { "database": "abi_demo", "schema": "public", "table": "customers", "column": "phone" },
      "joinType": "left",
      "cardinality": "many_to_one",
      "description": "bad relation"
    }
  ],
  "terms": [
    {
      "kind": "metric",
      "code": "order_count",
      "name": "订单数",
      "definition": "订单总数",
      "aggregationSql": "COUNT(orders.id)",
      "referencedColumns": [{ "database": "abi_demo", "schema": "public", "table": "orders", "column": "id" }]
    },
    {
      "kind": "term",
      "code": "bad_phone_term",
      "name": "手机号术语",
      "definition": "ref unapproved col",
      "referencedColumns": [{ "database": "abi_demo", "schema": "public", "table": "customers", "column": "phone" }]
    }
  ]
}
\`\`\``;

    const result = parseAndValidateSemanticSuggestionOutput(raw, APPROVED_TABLES);
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0]?.displayName).toBe('客户');
    expect(result.columns).toHaveLength(1);
    expect(result.columns[0]?.column).toBe('status');
    expect(result.relations).toHaveLength(1);
    expect(result.terms).toHaveLength(1);
    expect(result.terms[0]?.code).toBe('order_count');
    // 1 unapproved table + 1 unapproved column + 1 unapproved relation + 1 unapproved term = 4
    expect(result.rejectedOutOfScopeCount).toBe(4);
  });

  it('rejects non-JSON or schema-invalid output cleanly', () => {
    expect(() =>
      parseAndValidateSemanticSuggestionOutput('not json at all', APPROVED_TABLES),
    ).toThrow(/JSON/i);
    expect(() =>
      parseAndValidateSemanticSuggestionOutput('{"tables": "invalid"}', APPROVED_TABLES),
    ).toThrow();
  });
});
