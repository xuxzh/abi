import type {
  ExplorationClarificationOption,
  ExplorationClarificationResponsePayload,
  ExplorationClarificationStatus,
} from '@abi/shared';
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'abi_exploration_clarification' })
export class ExplorationClarificationEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'conversation_id', type: 'uuid' })
  conversationId!: string;

  @Column({ name: 'task_id', type: 'uuid' })
  taskId!: string;

  @Column({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string;

  @Column({ type: 'varchar', length: 500 })
  question!: string;

  @Column({ name: 'ambiguity_tags', type: 'jsonb', default: () => "'[]'::jsonb" })
  ambiguityTags!: string[];

  @Column({ name: 'options', type: 'jsonb', default: () => "'[]'::jsonb" })
  options!: ExplorationClarificationOption[];

  @Column({ name: 'allow_free_text', type: 'boolean', default: true })
  allowFreeText!: boolean;

  @Column({ name: 'context_summary', type: 'varchar', length: 500, nullable: true })
  contextSummary!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'open' })
  status!: ExplorationClarificationStatus;

  @Column({ name: 'answered_by_task_id', type: 'uuid', nullable: true })
  answeredByTaskId!: string | null;

  @Column({ name: 'response_payload', type: 'jsonb', nullable: true })
  responsePayload!: ExplorationClarificationResponsePayload | null;

  @Column({ name: 'answered_at', type: 'timestamptz', nullable: true })
  answeredAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
