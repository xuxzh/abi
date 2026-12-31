import type { FunctionPermission } from '@abi/shared';
import { Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'abi_role_permission' })
export class RolePermissionEntity {
  @PrimaryColumn({ name: 'role_id', type: 'uuid' })
  roleId!: string;

  @PrimaryColumn({ name: 'permission_code', type: 'varchar', length: 64 })
  permissionCode!: FunctionPermission;
}
