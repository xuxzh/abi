import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

export const REFRESH_COOKIE_NAME = 'abi_refresh_token';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function constantTimeEqualSha256(provided: string, expected: string): boolean {
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function isSecureRequest(request: Request): boolean {
  if (request.secure) {
    return true;
  }
  const forwarded = request.header('x-forwarded-proto');
  if (!forwarded) {
    return false;
  }
  const firstProto = forwarded.split(',')[0]?.trim().toLowerCase();
  return firstProto === 'https';
}

export function extractClientIp(request: Request): string | null {
  const raw = request.ip ?? request.socket?.remoteAddress ?? null;
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 64) : null;
}

export function extractUserAgent(request: Request): string | null {
  const ua = request.header('user-agent');
  if (!ua) return null;
  const trimmed = ua.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 512) : null;
}

/**
 * TypeORM's PostgresQueryRunner returns `[rows, affectedCount]` for `UPDATE ... RETURNING`
 * and `DELETE ... RETURNING` statements. This helper unwraps the row array safely.
 */
export function unpackMutationRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) {
    return [];
  }
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return result as T[];
}
