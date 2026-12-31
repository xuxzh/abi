import type {
  ModelProviderAuthMode,
  ModelProviderProtocol,
  ModelProviderStatus,
} from '@abi/shared';
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'abi_model_provider' })
export class ModelProviderEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  name!: string;

  @Column({ type: 'varchar', length: 32 })
  protocol!: ModelProviderProtocol;

  @Column({ name: 'base_url', type: 'varchar', length: 512 })
  baseUrl!: string;

  @Column({ name: 'auth_mode', type: 'varchar', length: 16, default: 'api_key' })
  authMode!: ModelProviderAuthMode;

  @Column({ name: 'allow_private_http', type: 'boolean', default: false })
  allowPrivateHttp!: boolean;

  @Column({ name: 'extra_header_names', type: 'jsonb', default: () => "'[]'::jsonb" })
  extraHeaderNames!: string[];

  @Column({ type: 'varchar', length: 16, default: 'active' })
  status!: ModelProviderStatus;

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
