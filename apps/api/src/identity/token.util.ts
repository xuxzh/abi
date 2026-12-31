import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

export { extractClientIp, extractUserAgent } from '../core/http/mutation-meta.js';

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
