import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DataSourceSecretKind } from '@abi/shared';

export const DATA_SOURCE_SECRET_KEY_VERSION = 'v1' as const;
export const DATA_SOURCE_SECRET_ALGORITHM = 'aes-256-gcm' as const;
const REQUIRED_KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export interface DataSourceSecretContext {
  readonly dataSourceId: string;
  readonly secretKind: DataSourceSecretKind;
}

export interface EncryptedDataSourceSecret {
  readonly keyVersion: string;
  readonly algorithm: typeof DATA_SOURCE_SECRET_ALGORITHM;
  readonly iv: string;
  readonly authTag: string;
  readonly ciphertext: string;
}

export class DataSourceSecretDecryptionError extends Error {
  constructor(message: string = 'Failed to decrypt data source credential') {
    super(message);
    this.name = 'DataSourceSecretDecryptionError';
  }
}

function assertValidKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== REQUIRED_KEY_BYTES) {
    throw new RangeError('DATA_SOURCE_SECRET_KEY must decode to exactly 32 bytes');
  }
}

export function buildSecretAad(context: DataSourceSecretContext): Buffer {
  const dataSourceId = context.dataSourceId.trim();
  if (dataSourceId.length === 0) {
    throw new RangeError('dataSourceId must be non-empty for secret AAD');
  }
  return Buffer.from(`${dataSourceId}:${context.secretKind}`, 'utf8');
}

export function encryptDataSourceSecret(
  plaintext: string,
  key: Buffer,
  context: DataSourceSecretContext,
): EncryptedDataSourceSecret {
  assertValidKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(DATA_SOURCE_SECRET_ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  cipher.setAAD(buildSecretAad(context));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

  return {
    keyVersion: DATA_SOURCE_SECRET_KEY_VERSION,
    algorithm: DATA_SOURCE_SECRET_ALGORITHM,
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

export function decryptDataSourceSecret(
  payload: EncryptedDataSourceSecret,
  key: Buffer,
  context: DataSourceSecretContext,
): string {
  assertValidKey(key);
  if (payload.algorithm !== DATA_SOURCE_SECRET_ALGORITHM) {
    throw new DataSourceSecretDecryptionError('Unsupported data source secret algorithm');
  }
  if (payload.keyVersion !== DATA_SOURCE_SECRET_KEY_VERSION) {
    throw new DataSourceSecretDecryptionError('Unsupported data source secret key version');
  }

  let iv: Buffer;
  let authTag: Buffer;
  let ciphertext: Buffer;
  try {
    iv = Buffer.from(payload.iv, 'base64');
    authTag = Buffer.from(payload.authTag, 'base64');
    ciphertext = Buffer.from(payload.ciphertext, 'base64');
  } catch {
    throw new DataSourceSecretDecryptionError();
  }

  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new DataSourceSecretDecryptionError();
  }

  try {
    const decipher = createDecipheriv(DATA_SOURCE_SECRET_ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(buildSecretAad(context));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // Never include plaintext, ciphertext, IV, or auth tag in error output.
    throw new DataSourceSecretDecryptionError();
  }
}
