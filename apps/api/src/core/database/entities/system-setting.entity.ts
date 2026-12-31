import type { SystemSettingKey } from '@abi/shared';
import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'abi_system_setting' })
export class SystemSettingEntity {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  key!: SystemSettingKey;

  @Column({ type: 'jsonb' })
  value!: unknown;

  @Column({ type: 'integer', default: 1 })
  version!: number;

  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
