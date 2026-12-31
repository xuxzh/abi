import type { EntityManager } from 'typeorm';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';

export interface DeleteDataSourceCascadeParams {
  readonly db: PlatformDatabaseService;
  readonly manager: EntityManager;
  readonly dataSourceId: string;
  readonly revokedBy: string;
  readonly revokedAt: Date;
  readonly revokeReason: string;
}

/**
 * Deletes a data source along with its dependent secret, schema snapshot, and
 * approved columns inside the caller's platform DB transaction, and revokes all
 * active resource grants pointing at that data source.
 */
export async function deleteDataSourceCascadeInTx(
  params: DeleteDataSourceCascadeParams,
): Promise<{ readonly revokedGrantCount: number }> {
  const { db, manager, dataSourceId, revokedBy, revokedAt, revokeReason } = params;

  await db.query(
    'DELETE FROM abi_data_source_approved_column WHERE data_source_id = $1',
    [dataSourceId],
    manager,
  );
  await db.query(
    'DELETE FROM abi_data_source_schema_snapshot WHERE data_source_id = $1',
    [dataSourceId],
    manager,
  );
  await db.query(
    'DELETE FROM abi_data_source_secret WHERE data_source_id = $1',
    [dataSourceId],
    manager,
  );

  const revokedRows = await db.query<{ id: string }>(
    `UPDATE abi_resource_grant
     SET revoked_at = $1, revoked_by = $2, revoke_reason = $3
     WHERE resource_kind = 'data_source'
       AND resource_id = $4
       AND revoked_at IS NULL
     RETURNING id`,
    [revokedAt, revokedBy, revokeReason, dataSourceId],
    manager,
  );

  await db.query('DELETE FROM abi_data_source WHERE id = $1', [dataSourceId], manager);

  return { revokedGrantCount: revokedRows.length };
}
