import type { TaskAction, TaskStatus, TaskTerminationCategory } from '@abi/shared';
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'abi_agent_task' })
export class AgentTaskEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'conversation_id', type: 'uuid' })
  conversationId!: string;

  @Column({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string;

  @Column({ name: 'client_request_id', type: 'uuid' })
  clientRequestId!: string;

  @Column({ name: 'request_fingerprint_version', type: 'integer', default: 1 })
  requestFingerprintVersion!: number;

  @Column({ name: 'request_fingerprint', type: 'char', length: 64 })
  requestFingerprint!: string;

  @Column({ type: 'varchar', length: 32 })
  action!: TaskAction;

  @Column({ name: 'related_task_id', type: 'uuid', nullable: true })
  relatedTaskId!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'accepted' })
  status!: TaskStatus;

  @Column({ name: 'reason_code', type: 'varchar', length: 64, nullable: true })
  reasonCode!: string | null;

  @Column({ name: 'termination_category', type: 'varchar', length: 32, nullable: true })
  terminationCategory!: TaskTerminationCategory | null;

  @Column({ name: 'model_id', type: 'uuid', nullable: true })
  modelId!: string | null;

  @Column({ name: 'provider_id', type: 'uuid', nullable: true })
  providerId!: string | null;

  @Column({ name: 'skill_id', type: 'varchar', length: 64, nullable: true })
  skillId!: string | null;

  @Column({ name: 'skill_version', type: 'varchar', length: 32, nullable: true })
  skillVersion!: string | null;

  @Column({ name: 'execution_id', type: 'uuid', nullable: true })
  executionId!: string | null;

  @Column({ name: 'claimed_at', type: 'timestamptz', nullable: true })
  claimedAt!: Date | null;

  @Column({ name: 'input_snapshot', type: 'jsonb' })
  inputSnapshot!: Record<string, unknown>;

  @Column({ name: 'config_snapshot', type: 'jsonb' })
  configSnapshot!: Record<string, unknown>;

  @Column({ name: 'user_message_id', type: 'uuid', nullable: true })
  userMessageId!: string | null;

  @Column({ name: 'assistant_message_id', type: 'uuid', nullable: true })
  assistantMessageId!: string | null;

  @Column({ name: 'next_event_seq', type: 'integer', default: 1 })
  nextEventSeq!: number;

  @Column({ name: 'last_error_code', type: 'varchar', length: 64, nullable: true })
  lastErrorCode!: string | null;

  @Column({ name: 'last_error_message_key', type: 'varchar', length: 128, nullable: true })
  lastErrorMessageKey!: string | null;

  @Column({ name: 'model_calls_used', type: 'integer', default: 0 })
  modelCallsUsed!: number;

  @Column({ name: 'tool_calls_used', type: 'integer', default: 0 })
  toolCallsUsed!: number;

  @Column({ name: 'accepted_at', type: 'timestamptz', default: () => 'now()' })
  acceptedAt!: Date;

  @Column({ name: 'started_at', type: 'timestamptz', nullable: true })
  startedAt!: Date | null;

  @Column({ name: 'cancelling_at', type: 'timestamptz', nullable: true })
  cancellingAt!: Date | null;

  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
