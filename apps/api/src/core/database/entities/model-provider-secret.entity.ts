import type { ModelSecretKind } from '@abi/shared';
import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

@Entity({ name: 'abi_model_provider_secret' })
export class ModelProviderSecretEntity {
  @PrimaryColumn({ name: 'provider_id', type: 'uuid' })
  providerId!: string;

  @PrimaryColumn({ name: 'secret_kind', type: 'varchar', length: 32 })
  secretKind!: ModelSecretKind;

  @Column({ name: 'key_version', type: 'varchar', length: 16, default: 'v1' })
  keyVersion!: string;

  @Column({ type: 'varchar', length: 32, default: 'aes-256-gcm' })
  algorithm!: 'aes-256-gcm';

  @Column({ type: 'varchar', length: 64 })
  iv!: string;

  @Column({ name: 'auth_tag', type: 'varchar', length: 64 })
  authTag!: string;

  @Column({ type: 'text' })
  ciphertext!: string;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
