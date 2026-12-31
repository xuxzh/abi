import type {
  ApprovedScopeColumnRef,
  SnapshotTable,
} from '@abi/shared';
import { describe, expect, it } from 'vitest';
import {
  DEMO_SOURCE_EXCLUDED_SENSITIVE_COLUMNS,
  buildDemoDataset,
  selectDefaultDemoApprovedColumns,
} from './demo-source.dataset.js';
import { buildDemoSemanticSeed } from './demo-source.semantics.js';
import {
  projectConfirmedSemanticCatalog,
  projectManageSemanticCatalog,
  type RawSemanticCatalogInput,
} from './semantic-drift.js';

const DS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const T_BASE = '2026-12-31T10:00:00.000Z';

function makeSnapshotTables(): SnapshotTable[] {
  return [
    {
      database: 'abi_demo',
      schema: 'public',
      name: 'customers',
      type: 'table',
      columns: [
        { name: 'id', dataType: 'integer', nullable: false },
        { name: 'full_name', dataType: 'varchar', nullable: false },
        { name: 'phone', dataType: 'varchar', nullable: false, isSensitive: true },
        { name: 'email', dataType: 'varchar', nullable: false, isSensitive: true },
        { name: 'address', dataType: 'varchar', nullable: false, isSensitive: true },
      ],
    },
    {
      database: 'abi_demo',
      schema: 'public',
      name: 'orders',
      type: 'table',
      columns: [
        { name: 'id', dataType: 'integer', nullable: false },
        { name: 'customer_id', dataType: 'integer', nullable: false },
        { name: 'status', dataType: 'varchar', nullable: false },
        { name: 'total_amount', dataType: 'numeric', nullable: false },
        { name: 'currency', dataType: 'char', nullable: false },
      ],
    },
  ];
}

function makeApprovedRefs(): ApprovedScopeColumnRef[] {
  return [
    { database: 'abi_demo', schema: 'public', table: 'customers', column: 'id' },
    { database: 'abi_demo', schema: 'public', table: 'customers', column: 'full_name' },
    { database: 'abi_demo', schema: 'public', table: 'orders', column: 'id' },
    { database: 'abi_demo', schema: 'public', table: 'orders', column: 'customer_id' },
    { database: 'abi_demo', schema: 'public', table: 'orders', column: 'status' },
    { database: 'abi_demo', schema: 'public', table: 'orders', column: 'total_amount' },
    { database: 'abi_demo', schema: 'public', table: 'orders', column: 'currency' },
  ];
}

function makeRawCatalog(): RawSemanticCatalogInput {
  return {
    dataSourceId: DS_ID,
    tables: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        displayName: '订单',
        description: '订单主表',
        aliases: ['order'],
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'gone_table',
        displayName: '已删表',
        description: '',
        aliases: [],
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
    ],
    columns: [
      {
        id: '00000000-0000-4000-8000-000000000011',
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        column: 'total_amount',
        displayName: '总金额',
        description: '',
        aliases: [],
        semanticRole: 'measure',
        unit: null,
        enumValues: [],
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
      {
        id: '00000000-0000-4000-8000-000000000012',
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        column: 'status',
        displayName: '草稿状态列',
        description: '',
        aliases: [],
        semanticRole: 'status',
        unit: null,
        enumValues: [],
        status: 'draft',
        sourceOrigin: 'ai_suggested',
        confirmedBy: null,
        confirmedAt: null,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
      {
        id: '00000000-0000-4000-8000-000000000013',
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'customers',
        column: 'phone',
        displayName: '客户手机号',
        description: '敏感列不应泄露给 use 端',
        aliases: [],
        semanticRole: 'attribute',
        unit: null,
        enumValues: [],
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
    ],
    relations: [
      {
        id: '00000000-0000-4000-8000-000000000021',
        dataSourceId: DS_ID,
        source: { database: 'abi_demo', schema: 'public', table: 'orders', column: 'customer_id' },
        target: { database: 'abi_demo', schema: 'public', table: 'customers', column: 'id' },
        joinType: 'inner',
        cardinality: 'many_to_one',
        description: '健康关联',
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
      {
        id: '00000000-0000-4000-8000-000000000022',
        dataSourceId: DS_ID,
        source: { database: 'abi_demo', schema: 'public', table: 'orders', column: 'customer_id' },
        target: { database: 'abi_demo', schema: 'public', table: 'customers', column: 'phone' },
        joinType: 'inner',
        cardinality: 'many_to_one',
        description: '引用未批准列',
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
      {
        id: '00000000-0000-4000-8000-000000000023',
        dataSourceId: DS_ID,
        source: { database: 'abi_demo', schema: 'public', table: 'orders', column: 'legacy_fk' },
        target: { database: 'abi_demo', schema: 'public', table: 'customers', column: 'id' },
        joinType: 'left',
        cardinality: 'many_to_one',
        description: '引用已删列',
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
    ],
    terms: [
      {
        id: '00000000-0000-4000-8000-000000000031',
        dataSourceId: DS_ID,
        kind: 'metric',
        code: 'healthy_sales',
        name: '健康销售额',
        aliases: [],
        definition: '有效销售金额',
        filterSql: "orders.status = 'completed'",
        aggregationSql: 'SUM(orders.total_amount)',
        referencedColumns: [
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'status' },
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'total_amount' },
        ],
        unit: 'currency',
        currencyNote: '按币种分列',
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
      {
        id: '00000000-0000-4000-8000-000000000032',
        dataSourceId: DS_ID,
        kind: 'metric',
        code: 'draft_metric',
        name: '草稿指标',
        aliases: [],
        definition: '不应暴露给 use 端',
        filterSql: null,
        aggregationSql: 'COUNT(*)',
        referencedColumns: [],
        unit: null,
        currencyNote: null,
        status: 'draft',
        sourceOrigin: 'ai_suggested',
        confirmedBy: null,
        confirmedAt: null,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
      {
        id: '00000000-0000-4000-8000-000000000033',
        dataSourceId: DS_ID,
        kind: 'metric',
        code: 'unapproved_metric',
        name: '未批准列指标',
        aliases: [],
        definition: '依赖 phone',
        filterSql: null,
        aggregationSql: 'COUNT(customers.phone)',
        referencedColumns: [
          { database: 'abi_demo', schema: 'public', table: 'customers', column: 'phone' },
        ],
        unit: null,
        currencyNote: null,
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
      {
        id: '00000000-0000-4000-8000-000000000034',
        dataSourceId: DS_ID,
        kind: 'metric',
        code: 'drifted_metric',
        name: '漂移指标',
        aliases: [],
        definition: '依赖已删除列',
        filterSql: null,
        aggregationSql: 'SUM(orders.old_amount)',
        referencedColumns: [
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'old_amount' },
        ],
        unit: null,
        currencyNote: null,
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: USER_ID,
        confirmedAt: T_BASE,
        createdAt: T_BASE,
        updatedAt: T_BASE,
      },
    ],
  };
}

describe('semantic-drift projections', () => {
  it('retains all entries and computes healthy / unapproved_ref / drifted_ref for manage view', () => {
    const result = projectManageSemanticCatalog(
      makeRawCatalog(),
      makeSnapshotTables(),
      makeApprovedRefs(),
    );

    expect(result.tables.find((t) => t.table === 'orders')?.driftStatus).toBe('healthy');
    expect(result.tables.find((t) => t.table === 'gone_table')?.driftStatus).toBe('drifted_ref');

    expect(result.columns.find((c) => c.column === 'total_amount')?.driftStatus).toBe('healthy');
    expect(result.columns.find((c) => c.column === 'phone')?.driftStatus).toBe('unapproved_ref');

    expect(result.relations.find((r) => r.target.column === 'id' && r.source.column === 'customer_id')?.driftStatus).toBe('healthy');
    expect(result.relations.find((r) => r.target.column === 'phone')?.driftStatus).toBe('unapproved_ref');
    expect(result.relations.find((r) => r.source.column === 'legacy_fk')?.driftStatus).toBe('drifted_ref');

    expect(result.terms.find((t) => t.code === 'healthy_sales')?.driftStatus).toBe('healthy');
    expect(result.terms.find((t) => t.code === 'unapproved_metric')?.driftStatus).toBe('unapproved_ref');
    expect(result.terms.find((t) => t.code === 'drifted_metric')?.driftStatus).toBe('drifted_ref');

    expect(result.summary.draftCount).toBe(2);
    expect(result.summary.driftedCount).toBe(3);
    expect(result.summary.unapprovedCount).toBe(3);
    expect(result.warnings.length).toBe(6);
  });

  it('excludes drafts, drifted, and unapproved entries from consumer view without leaking unapproved column names', () => {
    const result = projectConfirmedSemanticCatalog(
      makeRawCatalog(),
      makeSnapshotTables(),
      makeApprovedRefs(),
    );

    expect(result.tables.map((t) => t.table)).toEqual(['orders']);
    expect(result.columns.map((c) => c.column)).toEqual(['total_amount']);
    expect(result.relations).toHaveLength(1);
    expect(result.relations[0]?.target.column).toBe('id');
    expect(result.terms.map((t) => t.code)).toEqual(['healthy_sales']);

    // Explicitly warn about excluded confirmed drifted/unapproved relations & terms
    expect(result.driftWarnings.some((w) => w.key === 'unapproved_metric' && w.driftStatus === 'unapproved_ref')).toBe(true);
    expect(result.driftWarnings.some((w) => w.key === 'drifted_metric' && w.driftStatus === 'drifted_ref')).toBe(true);
    expect(result.driftWarnings.some((w) => w.entryType === 'relation' && w.driftStatus === 'drifted_ref')).toBe(true);
    expect(result.driftWarnings.some((w) => w.entryType === 'relation' && w.driftStatus === 'unapproved_ref')).toBe(true);

    // Must never leak raw unapproved column name `phone` or `old_amount` in consumer response
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('phone');
    expect(serialized).not.toContain('draft_metric');
    expect(serialized).not.toContain('old_amount');
  });

  it('treats all entries as drifted_ref fail-closed when snapshot is null', () => {
    const result = projectConfirmedSemanticCatalog(
      makeRawCatalog(),
      null,
      makeApprovedRefs(),
    );
    expect(result.tables).toEqual([]);
    expect(result.columns).toEqual([]);
    expect(result.relations).toEqual([]);
    expect(result.terms).toEqual([]);
    expect(result.driftWarnings.every((w) => w.driftStatus === 'drifted_ref' && w.reason === 'snapshot_missing')).toBe(true);
  });
});

describe('buildDemoSemanticSeed', () => {
  it('covers 4 tables, FKs, orders.status enum, valid_order term, CNY/USD valid_sales_amount metric, and never seeds excluded sensitive columns', () => {
    const dataset = buildDemoDataset();
    expect(dataset.customers.length).toBeGreaterThan(0);

    const seed = buildDemoSemanticSeed('abi_demo', 'public');
    expect(seed.tables.map((t) => t.table).sort()).toEqual([
      'customers',
      'order_items',
      'orders',
      'products',
    ]);

    // No sensitive columns seeded
    for (const col of seed.columns) {
      expect(DEMO_SOURCE_EXCLUDED_SENSITIVE_COLUMNS.has(`${col.table}.${col.column}`)).toBe(false);
    }

    const orderStatusCol = seed.columns.find((c) => c.table === 'orders' && c.column === 'status');
    expect(orderStatusCol?.enumValues.map((e) => e.value).sort()).toEqual(['cancelled', 'completed']);

    const currencyCol = seed.columns.find((c) => c.table === 'orders' && c.column === 'currency');
    expect(currencyCol?.enumValues.map((e) => e.value).sort()).toEqual(['CNY', 'USD']);

    expect(seed.relations.length).toBe(3);
    expect(seed.relations.some((r) => r.source.table === 'orders' && r.source.column === 'customer_id' && r.target.table === 'customers')).toBe(true);

    const validOrderTerm = seed.terms.find((t) => t.code === 'valid_order');
    expect(validOrderTerm?.kind).toBe('term');
    expect(validOrderTerm?.filterSql).toContain('completed');

    const validSalesMetric = seed.terms.find((t) => t.code === 'valid_sales_amount');
    expect(validSalesMetric?.kind).toBe('metric');
    expect(validSalesMetric?.aggregationSql).toContain('SUM(orders.total_amount)');
    expect(validSalesMetric?.filterSql).toContain('completed');
    expect(validSalesMetric?.currencyNote).toMatch(/CNY/);
    expect(validSalesMetric?.currencyNote).toMatch(/USD/);

    // Ensure every column referenced by demo seed is in default approved scope
    const fullTables: SnapshotTable[] = [
      {
        database: 'abi_demo',
        schema: 'public',
        name: 'customers',
        type: 'table',
        columns: ['id', 'customer_code', 'full_name', 'segment', 'region', 'phone', 'email', 'address', 'created_at'].map((name) => ({
          name,
          dataType: 'varchar',
          nullable: false,
        })),
      },
      {
        database: 'abi_demo',
        schema: 'public',
        name: 'products',
        type: 'table',
        columns: ['id', 'product_code', 'name', 'category', 'unit_price', 'active'].map((name) => ({
          name,
          dataType: 'varchar',
          nullable: false,
        })),
      },
      {
        database: 'abi_demo',
        schema: 'public',
        name: 'orders',
        type: 'table',
        columns: ['id', 'order_no', 'customer_id', 'order_date', 'status', 'subtotal_amount', 'discount_amount', 'total_amount', 'currency'].map((name) => ({
          name,
          dataType: 'varchar',
          nullable: false,
        })),
      },
      {
        database: 'abi_demo',
        schema: 'public',
        name: 'order_items',
        type: 'table',
        columns: ['id', 'order_id', 'product_id', 'quantity', 'unit_price', 'line_amount'].map((name) => ({
          name,
          dataType: 'varchar',
          nullable: false,
        })),
      },
    ];
    const approved = selectDefaultDemoApprovedColumns(fullTables).approvedColumns;
    const approvedKeys = new Set(approved.map((a) => `${a.table}.${a.column}`));
    for (const col of seed.columns) {
      expect(approvedKeys.has(`${col.table}.${col.column}`)).toBe(true);
    }
    for (const rel of seed.relations) {
      expect(approvedKeys.has(`${rel.source.table}.${rel.source.column}`)).toBe(true);
      expect(approvedKeys.has(`${rel.target.table}.${rel.target.column}`)).toBe(true);
    }
    for (const term of seed.terms) {
      for (const ref of term.referencedColumns) {
        expect(approvedKeys.has(`${ref.table}.${ref.column}`)).toBe(true);
      }
    }
  });
});
