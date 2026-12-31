import type { SemanticEntryStatus, SemanticSourceOrigin } from '@abi/shared';
import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'abi_semantic_table' })
export class SemanticTableEntity {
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

  @Column({ name: 'display_name', type: 'varchar', length: 128 })
  displayName!: string;

  @Column({ name: 'description', type: 'text', default: '' })
  description!: string;

  @Column({ name: 'aliases', type: 'jsonb', default: () => "'[]'::jsonb" })
  aliases!: string[];

  @Column({ name: 'status', type: 'varchar', length: 16, default: 'draft' })
  status!: SemanticEntryStatus;

  @Column({ name: 'source_origin', type: 'varchar', length: 24, default: 'manual' })
  sourceOrigin!: SemanticSourceOrigin;

  @Column({ name: 'confirmed_by', type: 'uuid', nullable: true })
  confirmedBy!: string | null;

  @Column({ name: 'confirmed_at', type: 'timestamptz', nullable: true })
  confirmedAt!: Date | null;

  @Column({ name: 'created_by', type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}
