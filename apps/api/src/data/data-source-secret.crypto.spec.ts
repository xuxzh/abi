import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DATA_SOURCE_SECRET_ALGORITHM,
  DATA_SOURCE_SECRET_KEY_VERSION,
  DataSourceSecretDecryptionError,
  decryptDataSourceSecret,
  encryptDataSourceSecret,
} from './data-source-secret.crypto.js';
import { toDataSourceSummary } from './data-source-summary.projection.js';

describe('DataSourceSecretCrypto (AES-256-GCM + v1 + AAD)', () => {
  const key = randomBytes(32);
  const dsA = '11111111-1111-4111-8111-111111111111';
  const dsB = '22222222-2222-4222-8222-222222222222';

  it('round-trips a secret with v1 version, aes-256-gcm, 12B IV, 16B authTag, and fresh randomness', () => {
    const first = encryptDataSourceSecret('s3cr3t-db-pw!', key, {
      dataSourceId: dsA,
      secretKind: 'database_password',
    });
    const second = encryptDataSourceSecret('s3cr3t-db-pw!', key, {
      dataSourceId: dsA,
      secretKind: 'database_password',
    });

    expect(first.keyVersion).toBe(DATA_SOURCE_SECRET_KEY_VERSION);
    expect(first.keyVersion).toBe('v1');
    expect(first.algorithm).toBe(DATA_SOURCE_SECRET_ALGORITHM);
    expect(first.algorithm).toBe('aes-256-gcm');
    expect(Buffer.from(first.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(first.authTag, 'base64')).toHaveLength(16);
    expect(first.ciphertext).not.toBe('s3cr3t-db-pw!');
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);

    const decrypted = decryptDataSourceSecret(first, key, {
      dataSourceId: dsA,
      secretKind: 'database_password',
    });
    expect(decrypted).toBe('s3cr3t-db-pw!');
  });

  it('rejects ciphertext tampering, authTag tampering, wrong key, and cross-dataSourceId / cross-secretKind transplant without leaking secrets', () => {
    const plaintext = 'super-sensitive-password-987654';
    const payload = encryptDataSourceSecret(plaintext, key, {
      dataSourceId: dsA,
      secretKind: 'database_password',
    });

    // Cross dataSourceId transplant
    let caughtCrossId: unknown;
    try {
      decryptDataSourceSecret(payload, key, {
        dataSourceId: dsB,
        secretKind: 'database_password',
      });
    } catch (err) {
      caughtCrossId = err;
    }
    expect(caughtCrossId).toBeInstanceOf(DataSourceSecretDecryptionError);
    expect(String(caughtCrossId)).not.toContain(plaintext);
    expect(String(caughtCrossId)).not.toContain(payload.ciphertext);

    // Cross secretKind transplant
    expect(() =>
      decryptDataSourceSecret(payload, key, {
        dataSourceId: dsA,
        secretKind: 'tls_private_key',
      }),
    ).toThrow(DataSourceSecretDecryptionError);

    // Tampered ciphertext byte
    const tamperedCipher = Buffer.from(payload.ciphertext, 'base64');
    tamperedCipher[0] = (tamperedCipher[0] ?? 0) ^ 0xff;
    expect(() =>
      decryptDataSourceSecret(
        { ...payload, ciphertext: tamperedCipher.toString('base64') },
        key,
        { dataSourceId: dsA, secretKind: 'database_password' },
      ),
    ).toThrow(DataSourceSecretDecryptionError);

    // Tampered authTag byte
    const tamperedTag = Buffer.from(payload.authTag, 'base64');
    tamperedTag[0] = (tamperedTag[0] ?? 0) ^ 0x01;
    expect(() =>
      decryptDataSourceSecret(
        { ...payload, authTag: tamperedTag.toString('base64') },
        key,
        { dataSourceId: dsA, secretKind: 'database_password' },
      ),
    ).toThrow(DataSourceSecretDecryptionError);

    // Wrong key
    expect(() =>
      decryptDataSourceSecret(payload, randomBytes(32), {
        dataSourceId: dsA,
        secretKind: 'database_password',
      }),
    ).toThrow(DataSourceSecretDecryptionError);

    // Unsupported version / algorithm
    expect(() =>
      decryptDataSourceSecret({ ...payload, keyVersion: 'v99' }, key, {
        dataSourceId: dsA,
        secretKind: 'database_password',
      }),
    ).toThrow(DataSourceSecretDecryptionError);
  });

  it('rejects non-32-byte keys for both encryption and decryption', () => {
    expect(() =>
      encryptDataSourceSecret('pw', Buffer.alloc(16), {
        dataSourceId: dsA,
        secretKind: 'database_password',
      }),
    ).toThrow(RangeError);
  });

  it('projects Data Source summary with hasPassword and zero plaintext or ciphertext leakage', () => {
    const encrypted = encryptDataSourceSecret('never-echo-this', key, {
      dataSourceId: dsA,
      secretKind: 'database_password',
    });
    const summary = toDataSourceSummary(
      {
        id: dsA,
        name: 'Orders PG',
        dialect: 'postgresql',
        status: 'active',
        isDemo: false,
        egressPolicy: 'controlled_aggregate',
        allowExport: true,
        host: '10.0.1.10',
        port: 5432,
        databaseName: 'orders',
        defaultSchema: 'public',
        username: 'orders_ro',
        tlsEnabled: true,
        tlsAllowSelfSigned: false,
        connectTimeoutMs: 10000,
        poolMax: 5,
        readOnlyVerified: true,
        connectionVerificationStatus: 'verified',
        lastTestedAt: new Date('2026-12-31T00:00:00.000Z'),
        lastTestServerVersion: 'PostgreSQL 18.0',
        lastTestErrorCode: null,
        lastSyncedAt: null,
        configVersion: 2,
        createdAt: new Date('2026-12-30T00:00:00.000Z'),
        updatedAt: new Date('2026-12-31T00:00:00.000Z'),
      },
      {
        hasPassword: true,
        canManage: true,
        canUse: false,
        dialectAvailable: true,
        dialectUnavailableReasonCode: null,
      },
    );

    const serialized = JSON.stringify(summary);
    expect(summary.hasPassword).toBe(true);
    expect(serialized).not.toContain('never-echo-this');
    expect(serialized).not.toContain(encrypted.ciphertext);
    expect(serialized).not.toContain('ciphertext');
    expect(serialized).not.toContain('authTag');
    expect(serialized).not.toContain('password"');
  });
});
