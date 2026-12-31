import { describe, expect, it, vi } from 'vitest';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { AuditWriteService } from '../system/audit/audit-write.service.js';
import type { DataSourceSchemaService } from './data-source-schema.service.js';
import { EgressGateService } from './egress-gate.service.js';

describe('EgressGateService', () => {
  it('fails closed when loading egress limits from the platform database fails', async () => {
    const db = {
      query: vi.fn(async () => {
        throw new Error('pg connection lost');
      }),
    } as unknown as PlatformDatabaseService;
    const schemaService = {
      loadApprovedActiveCatalog: vi.fn(async () => ({
        dialect: 'postgresql' as const,
        database: 'abi_demo',
        egressPolicy: 'controlled_aggregate' as const,
        activeEntries: [],
      })),
    } as unknown as DataSourceSchemaService;
    const audit = {
      recordOperation: vi.fn(async () => undefined),
    } as unknown as AuditWriteService;

    const service = new EgressGateService(db, schemaService, audit);

    await expect(
      service.gateAndAudit({
        resultId: '11111111-1111-4111-8111-111111111111',
        dataSourceId: '22222222-2222-4222-8222-222222222222',
        sql: 'SELECT COUNT(*) AS cnt FROM orders',
        sqlFingerprint: 'a'.repeat(64),
        columns: [{ name: 'cnt', logicalType: 'integer' }],
        rows: [[10]],
        truncated: false,
        durationMs: 5,
        taskSalt: 'salt',
        actorUserId: '33333333-3333-4333-8333-333333333333',
        actorUsername: 'alice',
      }),
    ).rejects.toThrow('pg connection lost');

    expect(audit.recordOperation).not.toHaveBeenCalled();
  });
});
