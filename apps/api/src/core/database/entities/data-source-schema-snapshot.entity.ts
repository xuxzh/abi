import type {
  SchemaSnapshotStatus,
  SchemaSnapshotTruncatedBy,
  SnapshotTable,
} from '@abi/shared';
import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'abi_data_source_schema_snapshot' })
export class DataSourceSchemaSnapshotEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'data_source_id', type: 'uuid' })
  dataSourceId!: string;

  @Column({ name: 'database_name', type: 'varchar', length: 128 })
  databaseName!: string;

  @Column({ name: 'schema_fingerprint', type: 'char', length: 64 })
  schemaFingerprint!: string;

  @Column({ type: 'varchar', length: 16, default: 'ok' })
  status!: SchemaSnapshotStatus;

  @Column({ type: 'boolean', default: false })
  truncated!: boolean;

  @Column({ name: 'truncated_by', type: 'jsonb', nullable: true })
  truncatedBy!: SchemaSnapshotTruncatedBy[] | null;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  tables!: SnapshotTable[];

  @Column({ name: 'synced_by', type: 'uuid', nullable: true })
  syncedBy!: string | null;

  @Column({ name: 'synced_at', type: 'timestamptz', default: () => 'now()' })
  syncedAt!: Date;
}
