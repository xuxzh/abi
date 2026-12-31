import type { ModelCurrency, ModelProbeStatus, ModelStatus } from '@abi/shared';
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'abi_model' })
export class ModelEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'provider_id', type: 'uuid' })
  providerId!: string;

  @Column({ name: 'upstream_model_id', type: 'varchar', length: 128 })
  upstreamModelId!: string;

  @Column({ name: 'display_name', type: 'varchar', length: 128 })
  displayName!: string;

  @Column({ name: 'context_window_tokens', type: 'integer' })
  contextWindowTokens!: number;

  @Column({ name: 'max_output_tokens', type: 'integer' })
  maxOutputTokens!: number;

  @Column({ type: 'varchar', length: 3 })
  currency!: ModelCurrency;

  @Column({
    name: 'input_price_per_million',
    type: 'numeric',
    precision: 18,
    scale: 6,
    nullable: true,
  })
  inputPricePerMillion!: string | null;

  @Column({
    name: 'output_price_per_million',
    type: 'numeric',
    precision: 18,
    scale: 6,
    nullable: true,
  })
  outputPricePerMillion!: string | null;

  @Column({
    name: 'cache_read_price_per_million',
    type: 'numeric',
    precision: 18,
    scale: 6,
    nullable: true,
  })
  cacheReadPricePerMillion!: string | null;

  @Column({
    name: 'cache_write_price_per_million',
    type: 'numeric',
    precision: 18,
    scale: 6,
    nullable: true,
  })
  cacheWritePricePerMillion!: string | null;

  @Column({ name: 'text_ready', type: 'boolean', default: false })
  textReady!: boolean;

  @Column({ name: 'streaming_ready', type: 'boolean', default: false })
  streamingReady!: boolean;

  @Column({ name: 'tool_calling_status', type: 'varchar', length: 16, default: 'unknown' })
  toolCallingStatus!: ModelProbeStatus;

  @Column({ name: 'usage_status', type: 'varchar', length: 16, default: 'unknown' })
  usageStatus!: ModelProbeStatus;

  @Column({ name: 'cancel_status', type: 'varchar', length: 16, default: 'unknown' })
  cancelStatus!: ModelProbeStatus;

  @Column({ name: 'probed_at', type: 'timestamptz', nullable: true })
  probedAt!: Date | null;

  @Column({ name: 'probed_config_version', type: 'integer', nullable: true })
  probedConfigVersion!: number | null;

  @Column({ type: 'varchar', length: 16, default: 'active' })
  status!: ModelStatus;

  @Column({ name: 'config_version', type: 'integer', default: 1 })
  configVersion!: number;

  @Column({ name: 'created_by', type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ name: 'archived_at', type: 'timestamptz', nullable: true })
  archivedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
