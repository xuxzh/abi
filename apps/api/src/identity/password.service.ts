import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import {
  DEFAULT_SYSTEM_SETTINGS,
  PasswordPolicySchema,
  formatPasswordViolationMessage,
  validatePasswordAgainstPolicy,
  type FieldError,
  type PasswordPolicy,
} from '@abi/shared';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { SystemSettingEntity } from '../core/database/entities/system-setting.entity.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { currentLocaleOrDefault } from '../core/http/request-context.js';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LEN = 64;
const SCRYPT_SALT_BYTES = 16;

function deriveScryptKey(
  password: string,
  salt: Buffer,
  keyLen: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

@Injectable()
export class PasswordService {
  constructor(@Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService) {}

  async hashPassword(plain: string): Promise<string> {
    const salt = randomBytes(SCRYPT_SALT_BYTES);
    const derived = await deriveScryptKey(plain, salt, SCRYPT_KEY_LEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    });
    return `scrypt$N=${SCRYPT_N}$r=${SCRYPT_R}$p=${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
  }

  async verifyPassword(plain: string, storedHash: string): Promise<boolean> {
    const parts = storedHash.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') {
      return false;
    }

    const nMatch = /^N=(\d+)$/.exec(parts[1] ?? '');
    const rMatch = /^r=(\d+)$/.exec(parts[2] ?? '');
    const pMatch = /^p=(\d+)$/.exec(parts[3] ?? '');
    const saltHex = parts[4];
    const hashHex = parts[5];

    if (!nMatch?.[1] || !rMatch?.[1] || !pMatch?.[1] || !saltHex || !hashHex) {
      return false;
    }

    const N = Number.parseInt(nMatch[1], 10);
    const r = Number.parseInt(rMatch[1], 10);
    const p = Number.parseInt(pMatch[1], 10);
    if (!Number.isSafeInteger(N) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p)) {
      return false;
    }

    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    if (salt.length === 0 || expected.length === 0 || expected.toString('hex') !== hashHex) {
      return false;
    }

    try {
      const derived = await deriveScryptKey(plain, salt, expected.length, { N, r, p });
      if (derived.length !== expected.length) {
        return false;
      }
      return timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }

  async getPasswordPolicy(manager?: EntityManager): Promise<PasswordPolicy> {
    const repo = manager
      ? manager.getRepository(SystemSettingEntity)
      : this.db.getRepository(SystemSettingEntity);
    const row = await repo.findOne({ where: { key: 'security.passwordPolicy' } });
    if (!row) {
      return DEFAULT_SYSTEM_SETTINGS['security.passwordPolicy'];
    }
    const parsed = PasswordPolicySchema.safeParse(row.value);
    return parsed.success ? parsed.data : DEFAULT_SYSTEM_SETTINGS['security.passwordPolicy'];
  }

  async assertPasswordPolicy(
    plain: string,
    options?: {
      readonly username?: string | null;
      readonly manager?: EntityManager;
      readonly field?: string;
    },
  ): Promise<void> {
    const policy = await this.getPasswordPolicy(options?.manager);
    const violations = validatePasswordAgainstPolicy(plain, policy, {
      username: options?.username,
    });
    if (violations.length === 0) {
      return;
    }

    const locale = currentLocaleOrDefault();
    const field = options?.field ?? 'password';
    const errors: FieldError[] = violations.map((violation) => ({
      field,
      code: violation.code,
      message: formatPasswordViolationMessage(locale, violation),
    }));

    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      messageKey: 'auth.passwordPolicyViolation',
      errors,
    });
  }
}
