import type { TaskMessageRole, TaskMessageStatus } from '@abi/shared';
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'abi_agent_message' })
export class AgentMessageEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'conversation_id', type: 'uuid' })
  conversationId!: string;

  @Column({ name: 'task_id', type: 'uuid' })
  taskId!: string;

  @Column({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string;

  @Column({ type: 'varchar', length: 16 })
  role!: TaskMessageRole;

  @Column({ type: 'varchar', length: 16 })
  status!: TaskMessageStatus;

  @Column({ type: 'text', default: '' })
  content!: string;

  @Column({ name: 'covered_event_seq', type: 'integer', default: 0 })
  coveredEventSeq!: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
