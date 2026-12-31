import type {
  SemanticColumnRef,
  SemanticEntryStatus,
  SemanticSourceOrigin,
  SemanticTermKind,
} from '@abi/shared';
import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'abi_semantic_term' })
export class SemanticTermEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'data_source_id', type: 'uuid' })
  dataSourceId!: string;

  @Column({ name: 'kind', type: 'varchar', length: 16 })
  kind!: SemanticTermKind;

  @Column({ name: 'code', type: 'varchar', length: 64 })
  code!: string;

  @Column({ name: 'name', type: 'varchar', length: 128 })
  name!: string;

  @Column({ name: 'aliases', type: 'jsonb', default: () => "'[]'::jsonb" })
  aliases!: string[];

  @Column({ name: 'definition', type: 'text' })
  definition!: string;

  @Column({ name: 'filter_sql', type: 'text', nullable: true })
  filterSql!: string | null;

  @Column({ name: 'aggregation_sql', type: 'text', nullable: true })
  aggregationSql!: string | null;

  @Column({ name: 'referenced_columns', type: 'jsonb', default: () => "'[]'::jsonb" })
  referencedColumns!: SemanticColumnRef[];

  @Column({ name: 'unit', type: 'varchar', length: 64, nullable: true })
  unit!: string | null;

  @Column({ name: 'currency_note', type: 'text', nullable: true })
  currencyNote!: string | null;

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
