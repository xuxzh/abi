import type {
  SemanticEntryStatus,
  SemanticRelationCardinality,
  SemanticRelationJoinType,
  SemanticSourceOrigin,
} from '@abi/shared';
import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'abi_semantic_relation' })
export class SemanticRelationEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'data_source_id', type: 'uuid' })
  dataSourceId!: string;

  @Column({ name: 'source_database', type: 'varchar', length: 128 })
  sourceDatabase!: string;

  @Column({ name: 'source_schema', type: 'varchar', length: 128 })
  sourceSchema!: string;

  @Column({ name: 'source_table', type: 'varchar', length: 128 })
  sourceTable!: string;

  @Column({ name: 'source_column', type: 'varchar', length: 128 })
  sourceColumn!: string;

  @Column({ name: 'target_database', type: 'varchar', length: 128 })
  targetDatabase!: string;

  @Column({ name: 'target_schema', type: 'varchar', length: 128 })
  targetSchema!: string;

  @Column({ name: 'target_table', type: 'varchar', length: 128 })
  targetTable!: string;

  @Column({ name: 'target_column', type: 'varchar', length: 128 })
  targetColumn!: string;

  @Column({ name: 'join_type', type: 'varchar', length: 16, default: 'inner' })
  joinType!: SemanticRelationJoinType;

  @Column({ name: 'cardinality', type: 'varchar', length: 24, default: 'many_to_one' })
  cardinality!: SemanticRelationCardinality;

  @Column({ name: 'description', type: 'text', default: '' })
  description!: string;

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
