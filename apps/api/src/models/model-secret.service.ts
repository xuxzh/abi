import type { ModelSecretKind } from '@abi/shared';
import {
  Inject,
  Injectable,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import {
  ModelSecretDecryptionError,
  decryptModelSecret,
  encryptModelSecret,
  type EncryptedModelSecret,
} from './model-secret.crypto.js';

@Injectable()
export class ModelSecretService {
  private readonly key: Buffer | null;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
  ) {
    if (!config.modelSecretKey) {
      this.key = null;
      return;
    }
    const decoded = Buffer.from(config.modelSecretKey, 'base64');
    if (decoded.length !== 32) {
      throw new Error('MODEL_SECRET_KEY must decode to exactly 32 bytes');
    }
    this.key = decoded;
  }

  isKeyConfigured(): boolean {
    return this.key !== null;
  }

  private requireKey(): Buffer {
    if (!this.key) {
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey: 'modelProvider.secretKeyNotConfigured',
      });
    }
    return this.key;
  }

  encrypt(
    providerId: string,
    secretKind: ModelSecretKind,
    plaintext: string,
  ): EncryptedModelSecret {
    return encryptModelSecret(plaintext, this.requireKey(), { providerId, secretKind });
  }

  decrypt(
    providerId: string,
    secretKind: ModelSecretKind,
    payload: EncryptedModelSecret,
  ): string {
    try {
      return decryptModelSecret(payload, this.requireKey(), { providerId, secretKind });
    } catch (error) {
      if (error instanceof ModelSecretDecryptionError) {
        throw new InternalServerErrorException({
          errorCode: 'INTERNAL_ERROR',
          messageKey: 'modelProvider.secretDecryptionFailed',
        });
      }
      throw error;
    }
  }

  async upsertSecret(
    providerId: string,
    secretKind: ModelSecretKind,
    plaintext: string,
    manager?: EntityManager,
  ): Promise<void> {
    const encrypted = this.encrypt(providerId, secretKind, plaintext);
    await this.db.query(
      `INSERT INTO abi_model_provider_secret
         (provider_id, secret_kind, key_version, algorithm, iv, auth_tag, ciphertext, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (provider_id, secret_kind) DO UPDATE
       SET key_version = EXCLUDED.key_version,
           algorithm = EXCLUDED.algorithm,
           iv = EXCLUDED.iv,
           auth_tag = EXCLUDED.auth_tag,
           ciphertext = EXCLUDED.ciphertext,
           updated_at = now()`,
      [
        providerId,
        secretKind,
        encrypted.keyVersion,
        encrypted.algorithm,
        encrypted.iv,
        encrypted.authTag,
        encrypted.ciphertext,
      ],
      manager,
    );
  }

  async deleteSecret(
    providerId: string,
    secretKind: ModelSecretKind,
    manager?: EntityManager,
  ): Promise<number> {
    const rows = await this.db.query<{ provider_id: string }>(
      `DELETE FROM abi_model_provider_secret
       WHERE provider_id = $1 AND secret_kind = $2
       RETURNING provider_id`,
      [providerId, secretKind],
      manager,
    );
    return rows.length;
  }

  async deleteAllSecretsForProvider(
    providerId: string,
    manager?: EntityManager,
  ): Promise<number> {
    const rows = await this.db.query<{ provider_id: string }>(
      `DELETE FROM abi_model_provider_secret
       WHERE provider_id = $1
       RETURNING provider_id`,
      [providerId],
      manager,
    );
    return rows.length;
  }

  async loadDecryptedSecret(
    providerId: string,
    secretKind: ModelSecretKind,
    manager?: EntityManager,
  ): Promise<string | null> {
    const rows = await this.db.query<{
      key_version: string;
      algorithm: 'aes-256-gcm';
      iv: string;
      auth_tag: string;
      ciphertext: string;
    }>(
      `SELECT key_version, algorithm, iv, auth_tag, ciphertext
       FROM abi_model_provider_secret
       WHERE provider_id = $1 AND secret_kind = $2`,
      [providerId, secretKind],
      manager,
    );
    const row = rows[0];
    if (!row) {
      return null;
    }
    return this.decrypt(providerId, secretKind, {
      keyVersion: row.key_version,
      algorithm: row.algorithm,
      iv: row.iv,
      authTag: row.auth_tag,
      ciphertext: row.ciphertext,
    });
  }

  async loadDecryptedExtraHeaders(
    providerId: string,
    manager?: EntityManager,
  ): Promise<Record<string, string>> {
    const raw = await this.loadDecryptedSecret(providerId, 'extra_headers', manager);
    if (!raw) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid header map');
      }
      const result: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          result[key] = value;
        }
      }
      return result;
    } catch {
      throw new InternalServerErrorException({
        errorCode: 'INTERNAL_ERROR',
        messageKey: 'modelProvider.secretDecryptionFailed',
      });
    }
  }
}
