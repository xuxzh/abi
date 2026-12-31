import type {
  ConversationStatus,
  DataSourceScopeMode,
  ExplorationConfirmedContext,
} from '@abi/shared';
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'abi_agent_conversation' })
export class AgentConversationEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string;

  @Column({ name: 'client_creation_id', type: 'uuid' })
  clientCreationId!: string;

  @Column({ type: 'varchar', length: 200, default: '' })
  title!: string;

  @Column({ type: 'varchar', length: 16, default: 'active' })
  status!: ConversationStatus;

  @Column({ name: 'active_data_source_mode', type: 'varchar', length: 24, default: 'none' })
  activeDataSourceMode!: DataSourceScopeMode;

  @Column({ name: 'active_data_source_id', type: 'uuid', nullable: true })
  activeDataSourceId!: string | null;

  @Column({ name: 'confirmed_context', type: 'jsonb', default: () => "'{}'::jsonb" })
  confirmedContext!: ExplorationConfirmedContext;

  @Column({ name: 'context_start_task_id', type: 'uuid', nullable: true })
  contextStartTaskId!: string | null;

  @Column({ name: 'context_start_at', type: 'timestamptz', nullable: true })
  contextStartAt!: Date | null;

  @Column({ name: 'last_activity_at', type: 'timestamptz', default: () => 'now()' })
  lastActivityAt!: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
