import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'abi_user_session_refresh_history' })
export class UserSessionRefreshHistoryEntity {
  @PrimaryColumn({ name: 'refresh_token_hash', type: 'char', length: 64 })
  refreshTokenHash!: string;

  @Column({ name: 'session_id', type: 'uuid' })
  sessionId!: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @Column({ name: 'token_family_id', type: 'uuid' })
  tokenFamilyId!: string;

  @Column({ name: 'rotated_at', type: 'timestamptz' })
  rotatedAt!: Date;
}
