import type { ColumnEgressMode, ColumnMaskingRule } from '@abi/shared';
import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'abi_data_source_approved_column' })
export class DataSourceApprovedColumnEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'data_source_id', type: 'uuid' })
  dataSourceId!: string;

  @Column({ name: 'database_name', type: 'varchar', length: 128 })
  databaseName!: string;

  @Column({ name: 'schema_name', type: 'varchar', length: 128 })
  schemaName!: string;

  @Column({ name: 'table_name', type: 'varchar', length: 128 })
  tableName!: string;

  @Column({ name: 'column_name', type: 'varchar', length: 128 })
  columnName!: string;

  @Column({ name: 'egress_mode', type: 'varchar', length: 24, default: 'inherit' })
  egressMode!: ColumnEgressMode;

  @Column({ name: 'masking_rule', type: 'varchar', length: 32, nullable: true })
  maskingRule!: ColumnMaskingRule | null;

  @Column({ name: 'approved_by', type: 'uuid', nullable: true })
  approvedBy!: string | null;

  @Column({ name: 'approved_at', type: 'timestamptz', default: () => 'now()' })
  approvedAt!: Date;
}
