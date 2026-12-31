import type { Request } from 'express';

export interface RequestClientMeta {
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

export interface MutationAuditMeta extends RequestClientMeta {
  readonly httpMethod: string;
  readonly httpPath: string;
}

export interface ActorAuditMeta extends MutationAuditMeta {
  readonly userId: string;
  readonly username: string;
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

export function sanitizeRequestPath(request: Request): string {
  const rawPath = request.originalUrl ?? request.url ?? request.path ?? '';
  return rawPath.split('?')[0] ?? rawPath;
}

export function buildMutationMeta(
  request: Request,
  options?: { readonly sanitizePath?: (path: string) => string },
): MutationAuditMeta {
  const basePath = sanitizeRequestPath(request);
  return {
    httpMethod: request.method,
    httpPath: options?.sanitizePath ? options.sanitizePath(basePath) : basePath,
    ipAddress: extractClientIp(request),
    userAgent: extractUserAgent(request),
  };
}
