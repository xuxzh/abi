import { describe, expect, it } from 'vitest';
import {
  BLOCKED_BY_EGRESS_PLACEHOLDER,
  EGRESS_DECISIONS,
  EGRESS_DEFAULT_MAX_MODEL_BYTES,
  EGRESS_DEFAULT_MAX_MODEL_CELL_CHARS,
  EGRESS_DEFAULT_MAX_MODEL_ROWS,
  EXPLORATION_EXPORT_DEFAULT_MAX_BYTES,
  EXPLORATION_EXPORT_DEFAULT_MAX_ROWS,
  EXPLORATION_EXPORT_DEFAULT_RATE_LIMIT_PER_MINUTE,
  EXPLORATION_RESULT_DEFAULT_RETENTION_DAYS,
  EgressDecisionSchema,
  EgressLimitsSchema,
  EgressModelPayloadSchema,
  REDACTED_VALUE_PLACEHOLDER,
} from '../egress-gate.js';

describe('@abi/shared egress gate contracts', () => {
  it('defines canonical egress decisions, placeholders, and M4 default limits', () => {
    expect(EGRESS_DECISIONS).toEqual([
      'metadata_only',
      'aggregate_allowed',
      'detail_allowed',
      'downgraded_to_user_only',
      'blocked',
    ]);
    for (const d of EGRESS_DECISIONS) {
      expect(EgressDecisionSchema.safeParse(d).success).toBe(true);
    }
    expect(EgressDecisionSchema.safeParse('allow_all').success).toBe(false);

    expect(EGRESS_DEFAULT_MAX_MODEL_ROWS).toBe(50);
    expect(EGRESS_DEFAULT_MAX_MODEL_BYTES).toBe(16_384);
    expect(EGRESS_DEFAULT_MAX_MODEL_CELL_CHARS).toBe(256);
    expect(EXPLORATION_RESULT_DEFAULT_RETENTION_DAYS).toBe(7);
    expect(EXPLORATION_EXPORT_DEFAULT_MAX_ROWS).toBe(5_000);
    expect(EXPLORATION_EXPORT_DEFAULT_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(EXPLORATION_EXPORT_DEFAULT_RATE_LIMIT_PER_MINUTE).toBe(5);
    expect(BLOCKED_BY_EGRESS_PLACEHOLDER).toBe('[BLOCKED_BY_EGRESS_POLICY]');
    expect(REDACTED_VALUE_PLACEHOLDER).toBe('[REDACTED]');
  });

  it('validates egress limits bounds', () => {
    expect(
      EgressLimitsSchema.parse({
        maxModelRows: 50,
        maxModelBytes: 16_384,
        maxModelCellChars: 256,
      }),
    ).toEqual({
      maxModelRows: 50,
      maxModelBytes: 16_384,
      maxModelCellChars: 256,
    });
    expect(
      EgressLimitsSchema.safeParse({
        maxModelRows: 0,
        maxModelBytes: 16_384,
        maxModelCellChars: 256,
      }).success,
    ).toBe(false);
    expect(
      EgressLimitsSchema.safeParse({
        maxModelRows: 501,
        maxModelBytes: 16_384,
        maxModelCellChars: 256,
      }).success,
    ).toBe(false);
  });

  it('validates strict metadata_only and row-bearing model payloads', () => {
    const metadataOnly = EgressModelPayloadSchema.parse({
      resultId: '11111111-1111-4111-8111-111111111111',
      dataSourceId: '22222222-2222-4222-8222-222222222222',
      columns: [{ name: 'currency', logicalType: 'string' }],
      rowCount: 12,
      truncated: false,
      durationMs: 25,
      egressPolicy: 'metadata_only',
      egressDecision: 'metadata_only',
      modelViewTruncated: false,
      maskedColumns: [],
      blockedColumns: ['email'],
    });
    expect(metadataOnly.rows).toBeUndefined();

    const detail = EgressModelPayloadSchema.parse({
      resultId: '11111111-1111-4111-8111-111111111111',
      dataSourceId: '22222222-2222-4222-8222-222222222222',
      columns: [{ name: 'currency', logicalType: 'string' }],
      rows: [['CNY']],
      rowCount: 1,
      truncated: false,
      durationMs: 18,
      egressPolicy: 'controlled_detail',
      egressDecision: 'detail_allowed',
      modelViewTruncated: false,
      maskedColumns: ['name'],
      blockedColumns: ['phone'],
    });
    expect(detail.rows).toEqual([['CNY']]);
    expect(
      EgressModelPayloadSchema.safeParse({ ...detail, extraField: true }).success,
    ).toBe(false);
  });
});
