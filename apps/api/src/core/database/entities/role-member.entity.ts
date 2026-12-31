import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'abi_role_member' })
export class RoleMemberEntity {
  @PrimaryColumn({ name: 'role_id', type: 'uuid' })
  roleId!: string;

  @PrimaryColumn({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
