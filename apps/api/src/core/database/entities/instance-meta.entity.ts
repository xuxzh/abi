import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'abi_instance_meta' })
export class InstanceMetaEntity {
  @PrimaryColumn({ type: 'smallint' })
  id!: number;

  @Column({ name: 'schema_baseline', type: 'text' })
  schemaBaseline!: string;

  @Column({ name: 'initialized_at', type: 'timestamptz' })
  initializedAt!: Date;

  @Column({ name: 'bootstrapped_at', type: 'timestamptz', nullable: true })
  bootstrappedAt!: Date | null;

  @Column({ name: 'bootstrapped_by_user_id', type: 'uuid', nullable: true })
  bootstrappedByUserId!: string | null;

  @Column({ name: 'bootstrap_token_hash', type: 'char', length: 64, nullable: true })
  bootstrapTokenHash!: string | null;
}
