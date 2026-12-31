import type { DataSourceSecretKind } from '@abi/shared';
import { Inject, Injectable, InternalServerErrorException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import {
  DataSourceSecretDecryptionError,
  decryptDataSourceSecret,
  encryptDataSourceSecret,
  type EncryptedDataSourceSecret,
} from './data-source-secret.crypto.js';

@Injectable()
export class DataSourceSecretService {
  private readonly key: Buffer;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
  ) {
    const decoded = Buffer.from(config.dataSourceSecretKey, 'base64');
    if (decoded.length !== 32) {
      throw new Error('DATA_SOURCE_SECRET_KEY must decode to exactly 32 bytes');
    }
    this.key = decoded;
  }

  encrypt(
    dataSourceId: string,
    plaintext: string,
    secretKind: DataSourceSecretKind = 'database_password',
  ): EncryptedDataSourceSecret {
    return encryptDataSourceSecret(plaintext, this.key, { dataSourceId, secretKind });
  }

  decrypt(
    dataSourceId: string,
    payload: EncryptedDataSourceSecret,
    secretKind: DataSourceSecretKind = 'database_password',
  ): string {
    try {
      return decryptDataSourceSecret(payload, this.key, { dataSourceId, secretKind });
    } catch (error) {
      if (error instanceof DataSourceSecretDecryptionError) {
        throw new InternalServerErrorException({
          errorCode: 'INTERNAL_ERROR',
          messageKey: 'dataSource.secretDecryptionFailed',
        });
      }
      throw error;
    }
  }

  async loadDecryptedPassword(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<string | null> {
    const rows = await this.db.query<{
      secret_kind: DataSourceSecretKind;
      key_version: string;
      algorithm: 'aes-256-gcm';
      iv: string;
      auth_tag: string;
      ciphertext: string;
    }>(
      `SELECT secret_kind, key_version, algorithm, iv, auth_tag, ciphertext
       FROM abi_data_source_secret
       WHERE data_source_id = $1`,
      [dataSourceId],
      manager,
    );
    const row = rows[0];
    if (!row) {
      return null;
    }
    return this.decrypt(
      dataSourceId,
      {
        keyVersion: row.key_version as 'v1',
        algorithm: row.algorithm,
        iv: row.iv,
        authTag: row.auth_tag,
        ciphertext: row.ciphertext,
      },
      row.secret_kind,
    );
  }
}
