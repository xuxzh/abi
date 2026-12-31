import type {
  ConnectionVerificationStatus,
  DataSourceDialect,
  DataSourceEgressPolicy,
  DataSourceStatus,
  DialectErrorCode,
} from '@abi/shared';
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'abi_data_source' })
export class DataSourceEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  name!: string;

  @Column({ type: 'varchar', length: 16 })
  dialect!: DataSourceDialect;

  @Column({ type: 'varchar', length: 16, default: 'active' })
  status!: DataSourceStatus;

  @Column({ name: 'is_demo', type: 'boolean', default: false })
  isDemo!: boolean;

  @Column({ name: 'egress_policy', type: 'varchar', length: 32, default: 'controlled_aggregate' })
  egressPolicy!: DataSourceEgressPolicy;

  @Column({ name: 'allow_export', type: 'boolean', default: true })
  allowExport!: boolean;

  @Column({ type: 'varchar', length: 253 })
  host!: string;

  @Column({ type: 'integer' })
  port!: number;

  @Column({ name: 'database_name', type: 'varchar', length: 128 })
  databaseName!: string;

  @Column({ name: 'default_schema', type: 'varchar', length: 128, nullable: true })
  defaultSchema!: string | null;

  @Column({ type: 'varchar', length: 128 })
  username!: string;

  @Column({ name: 'tls_enabled', type: 'boolean', default: false })
  tlsEnabled!: boolean;

  @Column({ name: 'tls_allow_self_signed', type: 'boolean', default: false })
  tlsAllowSelfSigned!: boolean;

  @Column({ name: 'connect_timeout_ms', type: 'integer', default: 10000 })
  connectTimeoutMs!: number;

  @Column({ name: 'pool_max', type: 'integer', default: 5 })
  poolMax!: number;

  @Column({ name: 'read_only_verified', type: 'boolean', default: false })
  readOnlyVerified!: boolean;

  @Column({ name: 'connection_verification_status', type: 'varchar', length: 16, default: 'unverified' })
  connectionVerificationStatus!: ConnectionVerificationStatus;

  @Column({ name: 'last_tested_at', type: 'timestamptz', nullable: true })
  lastTestedAt!: Date | null;

  @Column({ name: 'last_test_duration_ms', type: 'integer', nullable: true })
  lastTestDurationMs!: number | null;

  @Column({ name: 'last_test_server_version', type: 'varchar', length: 255, nullable: true })
  lastTestServerVersion!: string | null;

  @Column({ name: 'last_test_error_code', type: 'varchar', length: 64, nullable: true })
  lastTestErrorCode!: DialectErrorCode | null;

  @Column({ name: 'last_synced_at', type: 'timestamptz', nullable: true })
  lastSyncedAt!: Date | null;

  @Column({ name: 'config_version', type: 'integer', default: 1 })
  configVersion!: number;

  @Column({ name: 'created_by', type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
