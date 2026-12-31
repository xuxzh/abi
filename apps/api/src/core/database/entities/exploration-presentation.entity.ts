import type { AnalysisBlock, AnalysisDisclosures } from '@abi/shared';
import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'abi_exploration_presentation' })
export class ExplorationPresentationEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'conversation_id', type: 'uuid' })
  conversationId!: string;

  @Column({ name: 'task_id', type: 'uuid' })
  taskId!: string;

  @Column({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string;

  @Column({ type: 'varchar', length: 200 })
  title!: string;

  @Column({ name: 'period_label', type: 'varchar', length: 128, nullable: true })
  periodLabel!: string | null;

  @Column({ name: 'caveats', type: 'jsonb', default: () => "'[]'::jsonb" })
  caveats!: string[];

  @Column({ name: 'disclosures', type: 'jsonb', default: () => "'{}'::jsonb" })
  disclosures!: AnalysisDisclosures;

  @Column({ name: 'blocks', type: 'jsonb', default: () => "'[]'::jsonb" })
  blocks!: AnalysisBlock[];

  @Column({ name: 'validated_result_ids', type: 'jsonb', default: () => "'[]'::jsonb" })
  validatedResultIds!: string[];

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
