import type { DataSourceSecretKind } from '@abi/shared';
import { Inject, Injectable, InternalServerErrorException } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';
import {
  DataSourceSecretDecryptionError,
  decryptDataSourceSecret,
  encryptDataSourceSecret,
  type EncryptedDataSourceSecret,
} from './data-source-secret.crypto.js';

@Injectable()
export class DataSourceSecretService {
  private readonly key: Buffer;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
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
}
