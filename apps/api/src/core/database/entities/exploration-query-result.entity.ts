import type {
  ApprovedScopeColumnRef,
  ControlledQueryCellValue,
  ControlledQueryColumn,
  DataSourceDialect,
  DataSourceEgressPolicy,
  EgressModesAppliedMap,
  ExplorationEgressDecision,
  ExplorationTruncationReason,
} from '@abi/shared';
import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'abi_exploration_query_result' })
export class ExplorationQueryResultEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'conversation_id', type: 'uuid' })
  conversationId!: string;

  @Column({ name: 'task_id', type: 'uuid' })
  taskId!: string;

  @Column({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string;

  @Column({ name: 'data_source_id', type: 'uuid', nullable: true })
  dataSourceId!: string | null;

  @Column({ name: 'data_source_name', type: 'varchar', length: 128, default: '' })
  dataSourceName!: string;

  @Column({ type: 'varchar', length: 16 })
  dialect!: DataSourceDialect;

  @Column({ name: 'sql_text', type: 'text' })
  sqlText!: string;

  @Column({ name: 'sql_fingerprint', type: 'char', length: 64 })
  sqlFingerprint!: string;

  @Column({ name: 'param_names', type: 'jsonb', default: () => "'[]'::jsonb" })
  paramNames!: string[];

  @Column({ name: 'referenced_columns', type: 'jsonb', default: () => "'[]'::jsonb" })
  referencedColumns!: ApprovedScopeColumnRef[];

  @Column({ name: 'columns', type: 'jsonb', default: () => "'[]'::jsonb" })
  columns!: ControlledQueryColumn[];

  @Column({ name: 'rows', type: 'jsonb', nullable: true })
  rows!: ControlledQueryCellValue[][] | null;

  @Column({ name: 'row_count', type: 'integer', default: 0 })
  rowCount!: number;

  @Column({ name: 'rows_byte_size', type: 'integer', default: 0 })
  rowsByteSize!: number;

  @Column({ type: 'boolean', default: false })
  truncated!: boolean;

  @Column({ name: 'truncation_reason', type: 'varchar', length: 32, nullable: true })
  truncationReason!: ExplorationTruncationReason | null;

  @Column({ name: 'duration_ms', type: 'integer', default: 0 })
  durationMs!: number;

  @Column({ name: 'egress_policy_applied', type: 'varchar', length: 32 })
  egressPolicyApplied!: DataSourceEgressPolicy;

  @Column({ name: 'egress_decision', type: 'varchar', length: 32 })
  egressDecision!: ExplorationEgressDecision;

  @Column({ name: 'egress_modes_applied', type: 'jsonb', nullable: true })
  egressModesApplied!: EgressModesAppliedMap | null;

  @Column({ name: 'rows_purged_at', type: 'timestamptz', nullable: true })
  rowsPurgedAt!: Date | null;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
