import type { ApprovedScopeColumnRef, SnapshotTable } from '@abi/shared';
import { describe, expect, it } from 'vitest';
import {
  compareApprovedScopeWithSnapshot,
  computeSchemaFingerprint,
  diffApprovedScope,
  normalizeApprovedScopeRefs,
  planApprovedScopeEgress,
  projectActiveCatalogTables,
  validateApprovedScopeSelection,
} from './data-source-schema.service.js';

function makeTables(): SnapshotTable[] {
  return [
    {
      database: 'biz_db',
      schema: 'public',
      name: 'orders',
      type: 'table',
      primaryKey: ['id'],
      columns: [
        {
          name: 'id',
          dataType: 'bigint',
          nativeType: 'bigint',
          logicalType: 'bigint',
          nullable: false,
        },
        {
          name: 'amount',
          dataType: 'numeric',
          nativeType: 'numeric(18,2)',
          logicalType: 'decimal',
          nullable: false,
          comment: 'Order amount',
        },
        {
          name: 'customer_email',
          dataType: 'character varying',
          nativeType: 'character varying(255)',
          logicalType: 'string',
          nullable: true,
          isSensitive: true,
        },
      ],
    },
    {
      database: 'biz_db',
      schema: 'analytics',
      name: 'daily_sales',
      type: 'view',
      columns: [
        {
          name: 'sale_date',
          dataType: 'date',
          nativeType: 'date',
          logicalType: 'date',
          nullable: false,
        },
      ],
    },
  ];
}

describe('data-source-schema pure helpers', () => {
  it('computes a deterministic 64-char hex fingerprint independent of table/column ordering', () => {
    const tablesA = makeTables();
    const tablesB: SnapshotTable[] = [
      {
        ...tablesA[1]!,
        columns: [...tablesA[1]!.columns].reverse(),
      },
      {
        ...tablesA[0]!,
        columns: [...tablesA[0]!.columns].reverse(),
      },
    ];

    const fpA = computeSchemaFingerprint(tablesA);
    const fpB = computeSchemaFingerprint(tablesB);

    expect(fpA).toMatch(/^[0-9a-f]{64}$/);
    expect(fpB).toBe(fpA);

    const tablesModified = makeTables();
    tablesModified[0]!.columns.push({
      name: 'status',
      dataType: 'text',
      nativeType: 'text',
      logicalType: 'string',
      nullable: true,
    });
    expect(computeSchemaFingerprint(tablesModified)).not.toBe(fpA);
  });

  it('classifies active, missing_column, and missing_table drift without dropping approved rows', () => {
    const approvedRows = [
      {
        database: 'biz_db',
        schema: 'public',
        table: 'orders',
        column: 'id',
        approvedBy: '11111111-1111-4111-8111-111111111111',
        approvedAt: new Date('2026-12-31T10:00:00.000Z'),
      },
      {
        database: 'biz_db',
        schema: 'public',
        table: 'orders',
        column: 'removed_col',
        approvedBy: '11111111-1111-4111-8111-111111111111',
        approvedAt: new Date('2026-12-31T10:00:00.000Z'),
      },
      {
        database: 'biz_db',
        schema: 'public',
        table: 'deleted_table',
        column: 'x',
        approvedBy: null,
        approvedAt: new Date('2026-12-31T10:00:00.000Z'),
      },
    ];

    const compared = compareApprovedScopeWithSnapshot(approvedRows, makeTables());
    expect(compared.entries).toHaveLength(3);
    expect(compared.entries.find((e) => e.column === 'id')?.driftStatus).toBe('active');
    expect(compared.entries.find((e) => e.column === 'removed_col')?.driftStatus).toBe(
      'missing_column',
    );
    expect(compared.entries.find((e) => e.table === 'deleted_table')?.driftStatus).toBe(
      'missing_table',
    );
    expect(compared.driftedEntries).toHaveLength(2);
  });

  it('treats approved rows as drifted (missing_table) fail-closed when snapshot is null', () => {
    const compared = compareApprovedScopeWithSnapshot(
      [
        {
          database: 'biz_db',
          schema: 'public',
          table: 'orders',
          column: 'id',
          approvedBy: null,
          approvedAt: new Date('2026-12-31T10:00:00.000Z'),
        },
      ],
      null,
    );
    expect(compared.entries[0]?.driftStatus).toBe('missing_table');
    expect(compared.driftedEntries).toHaveLength(1);
  });

  it('projects catalog with only active approved columns and strips isSensitive', () => {
    const approvedRows = [
      {
        database: 'biz_db',
        schema: 'public',
        table: 'orders',
        column: 'id',
        approvedBy: null,
        approvedAt: new Date('2026-12-31T10:00:00.000Z'),
      },
      {
        database: 'biz_db',
        schema: 'public',
        table: 'orders',
        column: 'customer_email',
        approvedBy: null,
        approvedAt: new Date('2026-12-31T10:00:00.000Z'),
      },
      {
        database: 'biz_db',
        schema: 'public',
        table: 'orders',
        column: 'removed_col',
        approvedBy: null,
        approvedAt: new Date('2026-12-31T10:00:00.000Z'),
      },
    ];

    const catalogTables = projectActiveCatalogTables('postgresql', makeTables(), approvedRows);
    expect(catalogTables).toHaveLength(1);
    expect(catalogTables[0]?.name).toBe('orders');
    expect(catalogTables[0]?.columns.map((c) => c.name)).toEqual(['id', 'customer_email']);
    expect('isSensitive' in (catalogTables[0]?.columns[1] ?? {})).toBe(false);
    expect(catalogTables[0]?.columns[0]?.logicalType).toBe('bigint');
  });

  it('rejects wildcard identifiers and unknown columns while allowing retained drifted rows', () => {
    const tables = makeTables();
    const existingDrifted: ApprovedScopeColumnRef[] = [
      { database: 'biz_db', schema: 'public', table: 'orders', column: 'legacy_col' },
    ];

    expect(
      validateApprovedScopeSelection(
        [{ database: 'biz_db', schema: 'public', table: 'orders', column: '*' }],
        tables,
        existingDrifted,
      ).ok,
    ).toBe(false);

    expect(
      validateApprovedScopeSelection(
        [{ database: 'biz_db', schema: 'public', table: 'orders', column: 'does_not_exist' }],
        tables,
        existingDrifted,
      ).ok,
    ).toBe(false);

    const retainRes = validateApprovedScopeSelection(
      [
        { database: 'biz_db', schema: 'public', table: 'orders', column: 'legacy_col' },
        { database: 'biz_db', schema: 'public', table: 'orders', column: 'id' },
      ],
      tables,
      existingDrifted,
    );
    expect(retainRes.ok).toBe(true);
  });

  it('deduplicates, sorts, and computes accurate before/after diffs', () => {
    const before: ApprovedScopeColumnRef[] = [
      { database: 'biz_db', schema: 'public', table: 'orders', column: 'id' },
      { database: 'biz_db', schema: 'public', table: 'orders', column: 'old_col' },
    ];
    const submitted: ApprovedScopeColumnRef[] = [
      { database: 'biz_db', schema: 'public', table: 'orders', column: 'amount' },
      { database: 'biz_db', schema: 'public', table: 'orders', column: 'id' },
      { database: 'biz_db', schema: 'public', table: 'orders', column: 'id' },
    ];

    const normalized = normalizeApprovedScopeRefs(submitted);
    expect(normalized).toHaveLength(2);
    expect(normalized.map((r) => r.column)).toEqual(['amount', 'id']);

    const diff = diffApprovedScope(before, normalized);
    expect(diff.added.map((r) => r.column)).toEqual(['amount']);
    expect(diff.removed.map((r) => r.column)).toEqual(['old_col']);
  });

  it('preserves column egressMode and maskingRule when comparing approved scope entries', () => {
    const tables = makeTables();
    const comparison = compareApprovedScopeWithSnapshot(
      [
        {
          database: 'biz_db',
          schema: 'public',
          table: 'orders',
          column: 'id',
          approvedBy: null,
          approvedAt: new Date('2026-12-31T10:00:00.000Z'),
          egressMode: 'inherit',
          maskingRule: null,
        },
        {
          database: 'biz_db',
          schema: 'public',
          table: 'orders',
          column: 'customer_email',
          approvedBy: null,
          approvedAt: new Date('2026-12-31T10:00:00.000Z'),
          egressMode: 'block_egress',
          maskingRule: null,
        },
        {
          database: 'biz_db',
          schema: 'public',
          table: 'orders',
          column: 'amount',
          approvedBy: null,
          approvedAt: new Date('2026-12-31T10:00:00.000Z'),
          egressMode: 'masked',
          maskingRule: 'hash',
        },
      ],
      tables,
    );

    expect(
      comparison.entries.map((entry) => ({
        column: entry.column,
        egressMode: entry.egressMode,
        maskingRule: entry.maskingRule,
      })),
    ).toEqual([
      { column: 'amount', egressMode: 'masked', maskingRule: 'hash' },
      { column: 'customer_email', egressMode: 'block_egress', maskingRule: null },
      { column: 'id', egressMode: 'inherit', maskingRule: null },
    ]);
  });

  it('defaults newly added sensitive columns to block_egress, preserves existing settings, and rejects relaxing metadata_only', () => {
    const existing = [
      {
        database: 'biz_db',
        schema: 'public',
        table: 'orders',
        column: 'amount',
        approvedBy: null,
        approvedAt: new Date('2026-12-31T10:00:00.000Z'),
        egressMode: 'masked' as const,
        maskingRule: 'hash' as const,
      },
    ];

    const plan = planApprovedScopeEgress(
      'controlled_aggregate',
      [
        { database: 'biz_db', schema: 'public', table: 'orders', column: 'id' },
        { database: 'biz_db', schema: 'public', table: 'orders', column: 'amount' },
        { database: 'biz_db', schema: 'public', table: 'orders', column: 'customer_email' },
      ],
      existing,
    );
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.added).toEqual([
        {
          ref: { database: 'biz_db', schema: 'public', table: 'orders', column: 'customer_email' },
          egressMode: 'block_egress',
          maskingRule: null,
        },
        {
          ref: { database: 'biz_db', schema: 'public', table: 'orders', column: 'id' },
          egressMode: 'inherit',
          maskingRule: null,
        },
      ]);
      // Omitting egressMode/maskingRule for existing column preserves it
      expect(plan.egressUpdated).toEqual([]);
      expect(plan.removed).toEqual([]);
    }

    // Omitting maskingRule while keeping egressMode=masked preserves existing rule ('hash')
    const preserveRulePlan = planApprovedScopeEgress(
      'controlled_detail',
      [
        {
          database: 'biz_db',
          schema: 'public',
          table: 'orders',
          column: 'amount',
          egressMode: 'masked',
        },
      ],
      existing,
    );
    expect(preserveRulePlan.ok).toBe(true);
    if (preserveRulePlan.ok) {
      expect(preserveRulePlan.egressUpdated).toEqual([]);
    }

    // Explicit maskingRule: null while egressMode=masked resets to default partial_mask
    const updatePlan = planApprovedScopeEgress(
      'controlled_detail',
      [
        {
          database: 'biz_db',
          schema: 'public',
          table: 'orders',
          column: 'amount',
          egressMode: 'masked',
          maskingRule: null,
        },
      ],
      existing,
    );
    expect(updatePlan.ok).toBe(true);
    if (updatePlan.ok) {
      expect(updatePlan.egressUpdated).toEqual([
        {
          ref: { database: 'biz_db', schema: 'public', table: 'orders', column: 'amount' },
          previousMode: 'masked',
          previousMaskingRule: 'hash',
          nextMode: 'masked',
          nextMaskingRule: 'partial_mask',
        },
      ]);
    }

    // metadata_only source forbids masked column egress
    const relaxAttempt = planApprovedScopeEgress(
      'metadata_only',
      [
        {
          database: 'biz_db',
          schema: 'public',
          table: 'orders',
          column: 'id',
          egressMode: 'masked',
          maskingRule: 'redact',
        },
      ],
      [],
    );
    expect(relaxAttempt.ok).toBe(false);
    if (!relaxAttempt.ok) {
      expect(relaxAttempt.reason).toBe('cannot_relax_metadata_only');
    }

    // maskingRule without masked mode is rejected
    const badRuleAttempt = planApprovedScopeEgress(
      'controlled_detail',
      [
        {
          database: 'biz_db',
          schema: 'public',
          table: 'orders',
          column: 'id',
          egressMode: 'inherit',
          maskingRule: 'hash',
        },
      ],
      [],
    );
    expect(badRuleAttempt.ok).toBe(false);
    if (!badRuleAttempt.ok) {
      expect(badRuleAttempt.reason).toBe('masking_rule_not_allowed');
    }
  });
});
