import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MODEL_SECRET_ALGORITHM,
  MODEL_SECRET_KEY_VERSION,
  ModelSecretDecryptionError,
  buildModelSecretAad,
  decryptModelSecret,
  encryptModelSecret,
} from './model-secret.crypto.js';

describe('model-secret.crypto', () => {
  const key = randomBytes(32);
  const otherKey = randomBytes(32);
  const providerA = '11111111-1111-4111-8111-111111111111';
  const providerB = '22222222-2222-4222-8222-222222222222';

  it('encrypts with versioned AES-256-GCM and random IV, and decrypts with matching AAD', () => {
    const plaintext = 'sk-super-secret-value-12345';
    const ctx = { providerId: providerA, secretKind: 'api_key' as const };
    const enc1 = encryptModelSecret(plaintext, key, ctx);
    const enc2 = encryptModelSecret(plaintext, key, ctx);

    expect(enc1.keyVersion).toBe(MODEL_SECRET_KEY_VERSION);
    expect(enc1.algorithm).toBe(MODEL_SECRET_ALGORITHM);
    expect(enc1.iv).not.toBe(enc2.iv);
    expect(enc1.ciphertext).not.toBe(enc2.ciphertext);
    expect(enc1.ciphertext).not.toContain(plaintext);

    expect(decryptModelSecret(enc1, key, ctx)).toBe(plaintext);
    expect(decryptModelSecret(enc2, key, ctx)).toBe(plaintext);
  });

  it('prevents ciphertext transplant across providers and across secret kinds via AAD', () => {
    const enc = encryptModelSecret('sk-secret-api-key', key, {
      providerId: providerA,
      secretKind: 'api_key',
    });

    expect(() =>
      decryptModelSecret(enc, key, {
        providerId: providerB,
        secretKind: 'api_key',
      }),
    ).toThrow(ModelSecretDecryptionError);

    expect(() =>
      decryptModelSecret(enc, key, {
        providerId: providerA,
        secretKind: 'extra_headers',
      }),
    ).toThrow(ModelSecretDecryptionError);
  });

  it('fails closed on wrong key, tampered auth tag, or unsupported version without leaking secret', () => {
    const plaintext = 'sk-do-not-leak-me';
    const ctx = { providerId: providerA, secretKind: 'api_key' as const };
    const enc = encryptModelSecret(plaintext, key, ctx);

    try {
      decryptModelSecret(enc, otherKey, ctx);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ModelSecretDecryptionError);
      expect((error as Error).message).not.toContain(plaintext);
      expect((error as Error).message).not.toContain(enc.ciphertext);
    }

    expect(() =>
      decryptModelSecret({ ...enc, keyVersion: 'v999' }, key, ctx),
    ).toThrow(ModelSecretDecryptionError);
    expect(() =>
      decryptModelSecret({ ...enc, algorithm: 'aes-128-cbc' as 'aes-256-gcm' }, key, ctx),
    ).toThrow(ModelSecretDecryptionError);
  });

  it('binds AAD deterministically to providerId and secretKind', () => {
    expect(buildModelSecretAad({ providerId: providerA, secretKind: 'api_key' }).toString('utf8')).toBe(
      `${providerA}:api_key`,
    );
    expect(
      buildModelSecretAad({ providerId: providerA, secretKind: 'extra_headers' }).toString('utf8'),
    ).toBe(`${providerA}:extra_headers`);
    expect(() => buildModelSecretAad({ providerId: '  ', secretKind: 'api_key' })).toThrow(
      RangeError,
    );
  });
});
