import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { ModelSecretKind } from '@abi/shared';

export const MODEL_SECRET_KEY_VERSION = 'v1' as const;
export const MODEL_SECRET_ALGORITHM = 'aes-256-gcm' as const;
const REQUIRED_KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export interface ModelSecretContext {
  readonly providerId: string;
  readonly secretKind: ModelSecretKind;
}

export interface EncryptedModelSecret {
  readonly keyVersion: string;
  readonly algorithm: typeof MODEL_SECRET_ALGORITHM;
  readonly iv: string;
  readonly authTag: string;
  readonly ciphertext: string;
}

export class ModelSecretDecryptionError extends Error {
  constructor(message: string = 'Failed to decrypt model credential') {
    super(message);
    this.name = 'ModelSecretDecryptionError';
  }
}

function assertValidKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== REQUIRED_KEY_BYTES) {
    throw new RangeError('MODEL_SECRET_KEY must decode to exactly 32 bytes');
  }
}

export function buildModelSecretAad(context: ModelSecretContext): Buffer {
  const providerId = context.providerId.trim();
  if (providerId.length === 0) {
    throw new RangeError('providerId must be non-empty for model secret AAD');
  }
  return Buffer.from(`${providerId}:${context.secretKind}`, 'utf8');
}

export function encryptModelSecret(
  plaintext: string,
  key: Buffer,
  context: ModelSecretContext,
): EncryptedModelSecret {
  assertValidKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(MODEL_SECRET_ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  cipher.setAAD(buildModelSecretAad(context));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

  return {
    keyVersion: MODEL_SECRET_KEY_VERSION,
    algorithm: MODEL_SECRET_ALGORITHM,
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

export function decryptModelSecret(
  payload: EncryptedModelSecret,
  key: Buffer,
  context: ModelSecretContext,
): string {
  assertValidKey(key);
  if (payload.algorithm !== MODEL_SECRET_ALGORITHM) {
    throw new ModelSecretDecryptionError('Unsupported model secret algorithm');
  }
  if (payload.keyVersion !== MODEL_SECRET_KEY_VERSION) {
    throw new ModelSecretDecryptionError('Unsupported model secret key version');
  }

  let iv: Buffer;
  let authTag: Buffer;
  let ciphertext: Buffer;
  try {
    iv = Buffer.from(payload.iv, 'base64');
    authTag = Buffer.from(payload.authTag, 'base64');
    ciphertext = Buffer.from(payload.ciphertext, 'base64');
  } catch {
    throw new ModelSecretDecryptionError();
  }

  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new ModelSecretDecryptionError();
  }

  try {
    const decipher = createDecipheriv(MODEL_SECRET_ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(buildModelSecretAad(context));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // Never include plaintext, ciphertext, IV, or auth tag in error output.
    throw new ModelSecretDecryptionError();
  }
}
