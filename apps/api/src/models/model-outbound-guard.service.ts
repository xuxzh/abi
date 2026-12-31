import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { FORBIDDEN_MODEL_EXTRA_HEADERS, ModelProviderBaseUrlSchema, normalizeProviderBaseUrl } from '@abi/shared';
import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';
import {
  DNS_LOOKUP,
  defaultDnsLookup,
  type DnsLookup,
  type DnsLookupAddress,
} from '../data/connection-security-guard.service.js';

export type OutboundIpClassification = 'public' | 'private' | 'loopback' | 'blocked';

export interface ValidatedOutboundTarget {
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: number;
  readonly normalizedBaseUrl: string;
  readonly basePath: string;
  readonly isPlaintextPrivateHttp: boolean;
  readonly resolvedAddresses: readonly DnsLookupAddress[];
  readonly pinnedAddress: DnsLookupAddress;
}

export interface SafeOutboundRequestOptions {
  readonly baseUrl: string;
  readonly path: string;
  readonly method: 'GET' | 'POST';
  readonly allowPrivateHttp: boolean;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
}

export interface SafeOutboundResponse {
  readonly statusCode: number;
  readonly connectedAddress: string;
  readonly body: string;
}

export interface SafeFetchOptions {
  readonly baseUrl: string;
  readonly allowPrivateHttp: boolean;
  readonly timeoutMs?: number;
  readonly onUpstreamClose?: () => void;
  readonly onConnected?: (remoteAddress: string) => void;
}

function headersInitToRecord(headersInit?: HeadersInit): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headersInit) return result;
  if (headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }
  if (Array.isArray(headersInit)) {
    for (const [key, value] of headersInit) {
      result[key] = value;
    }
    return result;
  }
  for (const [key, value] of Object.entries(headersInit)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }
  return result;
}

function requestBodyToBuffer(body: BodyInit | null | undefined): Buffer | null {
  if (body === null || body === undefined) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Buffer) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new BadRequestException({
    errorCode: 'VALIDATION_ERROR',
    messageKey: 'modelProvider.invalidBaseUrl',
  });
}

export function sanitizeOutboundExtraHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (FORBIDDEN_MODEL_EXTRA_HEADERS.has(key.toLowerCase())) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'modelProvider.invalidExtraHeaders',
      });
    }
    result[key] = value;
  }
  return result;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number.parseInt(part, 10);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function classifyIpv4(octets: [number, number, number, number]): OutboundIpClassification {
  const [a, b, c, d] = octets;
  // 0.0.0.0/8 (unspecified / this network)
  if (a === 0) return 'blocked';
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return 'blocked';
  // 224.0.0.0/4 (multicast)
  if (a >= 224 && a <= 239) return 'blocked';
  // 255.255.255.255 (broadcast)
  if (a === 255 && b === 255 && c === 255 && d === 255) return 'blocked';
  // 127.0.0.0/8 (loopback)
  if (a === 127) return 'loopback';
  // RFC1918 private ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  return 'public';
}

function expandIpv6Hextets(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0] ?? raw;
  const lower = withoutZone.toLowerCase();

  let normalized = lower;
  const lastColon = lower.lastIndexOf(':');
  if (lastColon !== -1 && lower.includes('.')) {
    const tail = lower.slice(lastColon + 1);
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${lower.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const groups = side.split(':');
    const result: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      result.push(Number.parseInt(group, 16));
    }
    return result;
  };

  if (doubleColonParts.length === 1) {
    const full = parseSide(doubleColonParts[0]!);
    return full && full.length === 8 ? full : null;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right || left.length + right.length >= 8) return null;
  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

export function classifyOutboundIpAddress(rawIp: string): OutboundIpClassification {
  const trimmed = rawIp.trim().split('%')[0] ?? rawIp.trim();
  const family = isIP(trimmed);
  if (family === 4) {
    const octets = parseIpv4Octets(trimmed);
    return octets ? classifyIpv4(octets) : 'blocked';
  }
  if (family === 6) {
    const hextets = expandIpv6Hextets(trimmed);
    if (!hextets) return 'blocked';

    // ::/128 (unspecified)
    if (hextets.every((h) => h === 0)) return 'blocked';
    // ::1/128 (loopback)
    if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) {
      return 'loopback';
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    const isV4Mapped =
      hextets[0] === 0 &&
      hextets[1] === 0 &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      hextets[5] === 0xffff;
    if (isV4Mapped) {
      return classifyIpv4([
        (hextets[6]! >> 8) & 0xff,
        hextets[6]! & 0xff,
        (hextets[7]! >> 8) & 0xff,
        hextets[7]! & 0xff,
      ]);
    }
    // fe80::/10 (link-local)
    if ((hextets[0]! & 0xffc0) === 0xfe80) return 'blocked';
    // ff00::/8 (multicast)
    if ((hextets[0]! & 0xff00) === 0xff00) return 'blocked';
    // fc00::/7 (unique local address / private IPv6)
    if ((hextets[0]! & 0xfe00) === 0xfc00) return 'private';
    return 'public';
  }
  return 'blocked';
}

const PRE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
]);

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, '');
  return lower === 'localhost' || lower.endsWith('.localhost');
}

export const MODEL_DNS_LOOKUP = Symbol('MODEL_DNS_LOOKUP');

@Injectable()
export class ModelOutboundGuardService {
  private readonly dnsLookup: DnsLookup;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() @Inject(MODEL_DNS_LOOKUP) dnsLookup?: DnsLookup,
  ) {
    this.dnsLookup = dnsLookup ?? defaultDnsLookup;
  }

  async validateTarget(input: {
    readonly baseUrl: string;
    readonly allowPrivateHttp: boolean;
  }): Promise<ValidatedOutboundTarget> {
    const parsedUrlCheck = ModelProviderBaseUrlSchema.safeParse(input.baseUrl);
    if (!parsedUrlCheck.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'modelProvider.invalidBaseUrl',
      });
    }

    const parsed = new URL(parsedUrlCheck.data);
    const protocol = parsed.protocol === 'https:' ? 'https:' : 'http:';
    const unbracketedHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const lowerHost = unbracketedHost.toLowerCase();
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : protocol === 'https:' ? 443 : 80;
    const basePath = parsed.pathname.replace(/\/+$/, '');
    const normalizedBaseUrl = normalizeProviderBaseUrl(parsedUrlCheck.data);

    if (this.config.nodeEnv === 'production' && isLoopbackHostname(lowerHost)) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'modelProvider.loopbackBlocked',
      });
    }

    const literalFamily = isIP(unbracketedHost);
    let resolvedAddresses: readonly DnsLookupAddress[];
    if (literalFamily === 4 || literalFamily === 6) {
      resolvedAddresses = [{ address: unbracketedHost, family: literalFamily }];
    } else {
      try {
        resolvedAddresses = await this.dnsLookup(unbracketedHost);
      } catch {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.connectionFailed',
        });
      }
      if (resolvedAddresses.length === 0) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.connectionFailed',
        });
      }
    }

    let hasPublic = false;
    for (const entry of resolvedAddresses) {
      const classification = classifyOutboundIpAddress(entry.address);
      if (classification === 'blocked') {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.hostBlocked',
        });
      }
      if (classification === 'loopback' && this.config.nodeEnv === 'production') {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.loopbackBlocked',
        });
      }
      if (classification === 'public') {
        hasPublic = true;
      }
    }

    const isPlaintextPrivateHttp = protocol === 'http:';
    if (isPlaintextPrivateHttp) {
      if (hasPublic) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.publicHttpBlocked',
        });
      }
      if (!input.allowPrivateHttp) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.privateHttpConfirmationRequired',
        });
      }
    }

    return {
      protocol,
      hostname: unbracketedHost,
      port,
      normalizedBaseUrl,
      basePath,
      isPlaintextPrivateHttp,
      resolvedAddresses,
      pinnedAddress: resolvedAddresses[0]!,
    };
  }

  /**
   * Executes a single outbound HTTP/HTTPS request pinned to a validated DNS result.
   * Rejects redirects (3xx), verifies TLS certificates unconditionally, and validates
   * the actual connected remote IP before returning the response.
   */
  async request(options: SafeOutboundRequestOptions): Promise<SafeOutboundResponse> {
    const target = await this.validateTarget({
      baseUrl: options.baseUrl,
      allowPrivateHttp: options.allowPrivateHttp,
    });

    const normalizedSubPath = options.path.startsWith('/') ? options.path : `/${options.path}`;
    const fullPath = `${target.basePath}${normalizedSubPath}`;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const maxBytes = options.maxResponseBytes ?? 1_048_576;

    const pinned = target.pinnedAddress;
    const pinnedLookup = (
      _hostname: string,
      opts: { all?: boolean },
      callback: (
        err: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void,
    ) => {
      if (opts && opts.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };

    const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;

    return new Promise<SafeOutboundResponse>((resolve, reject) => {
      const req = requestFn(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          path: fullPath,
          method: options.method,
          headers: options.headers,
          timeout: timeoutMs,
          signal: options.signal,
          // Always verify TLS certificates; never expose a toggle to disable.
          ...(target.protocol === 'https:'
            ? { rejectUnauthorized: true, servername: isIP(target.hostname) ? undefined : target.hostname }
            : {}),
          lookup: pinnedLookup as never,
        },
        (res) => {
          const remoteAddress = res.socket?.remoteAddress ?? pinned.address;
          const remoteClass = classifyOutboundIpAddress(remoteAddress);
          if (
            remoteClass === 'blocked' ||
            (remoteClass === 'loopback' && this.config.nodeEnv === 'production') ||
            (target.protocol === 'http:' && remoteClass === 'public')
          ) {
            res.destroy();
            reject(
              new BadRequestException({
                errorCode: 'VALIDATION_ERROR',
                messageKey: 'modelProvider.hostBlocked',
              }),
            );
            return;
          }

          const statusCode = res.statusCode ?? 0;
          // Explicitly reject all HTTP redirects (3xx).
          if (statusCode >= 300 && statusCode < 400) {
            res.resume();
            reject(
              new BadRequestException({
                errorCode: 'VALIDATION_ERROR',
                messageKey: 'modelProvider.redirectBlocked',
              }),
            );
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
              res.destroy();
              reject(
                new BadRequestException({
                  errorCode: 'VALIDATION_ERROR',
                  messageKey: 'modelProvider.connectionFailed',
                }),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            resolve({
              statusCode,
              connectedAddress: remoteAddress,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
          res.on('error', () => {
            reject(
              new BadRequestException({
                errorCode: 'VALIDATION_ERROR',
                messageKey: 'modelProvider.connectionFailed',
              }),
            );
          });
        },
      );

      req.on('timeout', () => {
        req.destroy();
        reject(
          new BadRequestException({
            errorCode: 'VALIDATION_ERROR',
            messageKey: 'modelProvider.timeout',
          }),
        );
      });

      req.on('error', (error: NodeJS.ErrnoException) => {
        const isTlsError =
          typeof error.code === 'string' &&
          (error.code.startsWith('ERR_TLS') ||
            error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
            error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
            error.code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
            error.code === 'CERT_HAS_EXPIRED' ||
            error.code === 'ERR_SSL_WRONG_VERSION_NUMBER');
        reject(
          new BadRequestException({
            errorCode: 'VALIDATION_ERROR',
            messageKey: isTlsError ? 'modelProvider.tlsFailed' : 'modelProvider.connectionFailed',
          }),
        );
      });

      if (options.body) {
        req.write(options.body);
      }
      req.end();
    });
  }

  /**
   * Returns a Web-standard `fetch` implementation bound strictly to a single validated
   * provider base URL. Used directly by `@earendil-works/pi-ai` adapters so streaming
   * chat and capability probes share the exact same SSRF, DNS-pinning, TLS, redirect,
   * and private-HTTP enforcement as connection tests.
   */
  createSafeFetch(options: SafeFetchOptions): typeof globalThis.fetch {
    const normalizedAllowedBase = normalizeProviderBaseUrl(options.baseUrl);
    const allowedParsed = new URL(normalizedAllowedBase);
    const allowedProtocol = allowedParsed.protocol;
    const allowedHostname = allowedParsed.hostname.toLowerCase();
    const allowedPort = allowedParsed.port
      ? Number.parseInt(allowedParsed.port, 10)
      : allowedProtocol === 'https:'
        ? 443
        : 80;
    const allowedBasePath = allowedParsed.pathname.replace(/\/+$/, '');

    return async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const target = await this.validateTarget({
        baseUrl: options.baseUrl,
        allowPrivateHttp: options.allowPrivateHttp,
      });

      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      let reqUrl: URL;
      try {
        reqUrl = new URL(rawUrl);
      } catch {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.invalidBaseUrl',
        });
      }

      const isAllowedAnthropicBetaQuery =
        reqUrl.search === '?beta=true' && reqUrl.pathname.endsWith('/messages');
      if (
        reqUrl.username !== '' ||
        reqUrl.password !== '' ||
        (reqUrl.search !== '' && !isAllowedAnthropicBetaQuery) ||
        reqUrl.hash !== ''
      ) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.invalidBaseUrl',
        });
      }

      const reqPort = reqUrl.port
        ? Number.parseInt(reqUrl.port, 10)
        : reqUrl.protocol === 'https:'
          ? 443
          : 80;
      const reqPathname = reqUrl.pathname;
      const pathWithinBase =
        allowedBasePath === '' ||
        reqPathname === allowedBasePath ||
        reqPathname.startsWith(`${allowedBasePath}/`);

      if (
        reqUrl.protocol !== allowedProtocol ||
        reqUrl.hostname.toLowerCase() !== allowedHostname ||
        reqPort !== allowedPort ||
        !pathWithinBase
      ) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.hostBlocked',
        });
      }

      const headers = headersInitToRecord(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      const bodyBuffer = requestBodyToBuffer(init?.body);
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

      const pinned = target.pinnedAddress;
      const pinnedLookup = (
        _hostname: string,
        opts: { all?: boolean },
        callback: (
          err: NodeJS.ErrnoException | null,
          address: string | Array<{ address: string; family: number }>,
          family?: number,
        ) => void,
      ) => {
        if (opts && opts.all) {
          callback(null, [{ address: pinned.address, family: pinned.family }]);
        } else {
          callback(null, pinned.address, pinned.family);
        }
      };

      const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;
      const requestPath = `${reqUrl.pathname}${reqUrl.search}`;

      return new Promise<Response>((resolve, reject) => {
        let settled = false;
        let upstreamClosedNotified = false;
        const notifyUpstreamClose = () => {
          if (!upstreamClosedNotified) {
            upstreamClosedNotified = true;
            options.onUpstreamClose?.();
          }
        };

        const req = requestFn(
          {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: requestPath,
            method,
            headers,
            timeout: options.timeoutMs ?? 30_000,
            signal: signal ?? undefined,
            ...(target.protocol === 'https:'
              ? {
                  rejectUnauthorized: true,
                  servername: isIP(target.hostname) ? undefined : target.hostname,
                }
              : {}),
            lookup: pinnedLookup as never,
          },
          (res) => {
            const remoteAddress = res.socket?.remoteAddress ?? pinned.address;
            const remoteClass = classifyOutboundIpAddress(remoteAddress);
            if (
              remoteClass === 'blocked' ||
              (remoteClass === 'loopback' && this.config.nodeEnv === 'production') ||
              (target.protocol === 'http:' && remoteClass === 'public')
            ) {
              res.destroy();
              notifyUpstreamClose();
              if (!settled) {
                settled = true;
                reject(
                  new BadRequestException({
                    errorCode: 'VALIDATION_ERROR',
                    messageKey: 'modelProvider.hostBlocked',
                  }),
                );
              }
              return;
            }

            options.onConnected?.(remoteAddress);

            const statusCode = res.statusCode ?? 0;
            if (statusCode >= 300 && statusCode < 400) {
              res.resume();
              res.on('close', notifyUpstreamClose);
              if (!settled) {
                settled = true;
                reject(
                  new BadRequestException({
                    errorCode: 'VALIDATION_ERROR',
                    messageKey: 'modelProvider.redirectBlocked',
                  }),
                );
              }
              return;
            }

            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (value === undefined) continue;
              if (Array.isArray(value)) {
                for (const item of value) {
                  responseHeaders.append(key, item);
                }
              } else {
                responseHeaders.set(key, value);
              }
            }

            const bodyStream = new ReadableStream<Uint8Array>({
              start(controller) {
                let closed = false;
                const closeOnce = () => {
                  if (!closed) {
                    closed = true;
                    try {
                      controller.close();
                    } catch {
                      // already closed or errored
                    }
                  }
                };
                const errorOnce = (err: unknown) => {
                  if (!closed) {
                    closed = true;
                    try {
                      controller.error(err);
                    } catch {
                      // already closed or errored
                    }
                  }
                };

                res.on('data', (chunk: Buffer) => {
                  if (closed) return;
                  try {
                    controller.enqueue(
                      new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
                    );
                  } catch {
                    res.destroy();
                  }
                });
                res.on('end', () => {
                  notifyUpstreamClose();
                  closeOnce();
                });
                res.on('close', () => {
                  notifyUpstreamClose();
                  closeOnce();
                });
                res.on('error', (err) => {
                  notifyUpstreamClose();
                  errorOnce(err);
                });
              },
              cancel() {
                res.destroy();
                req.destroy();
              },
            });

            if (!settled) {
              settled = true;
              const isNullBody = statusCode === 204 || statusCode === 205 || statusCode === 304;
              resolve(
                new Response(isNullBody ? null : bodyStream, {
                  status: statusCode,
                  statusText: res.statusMessage ?? '',
                  headers: responseHeaders,
                }),
              );
            }
          },
        );

        req.on('timeout', () => {
          req.destroy();
          notifyUpstreamClose();
          if (!settled) {
            settled = true;
            reject(
              new BadRequestException({
                errorCode: 'VALIDATION_ERROR',
                messageKey: 'modelProvider.timeout',
              }),
            );
          }
        });

        req.on('error', (error: NodeJS.ErrnoException) => {
          notifyUpstreamClose();
          if (settled) return;
          settled = true;
          if (signal?.aborted || error.name === 'AbortError' || error.code === 'ABORT_ERR') {
            reject(error);
            return;
          }
          const isTlsError =
            typeof error.code === 'string' &&
            (error.code.startsWith('ERR_TLS') ||
              error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
              error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
              error.code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
              error.code === 'CERT_HAS_EXPIRED' ||
              error.code === 'ERR_SSL_WRONG_VERSION_NUMBER');
          const sanitizedCause =
            typeof error.code === 'string' && PRE_CONNECT_ERROR_CODES.has(error.code)
              ? { code: error.code }
              : undefined;
          reject(
            new BadRequestException(
              {
                errorCode: 'VALIDATION_ERROR',
                messageKey: isTlsError ? 'modelProvider.tlsFailed' : 'modelProvider.connectionFailed',
              },
              sanitizedCause ? { cause: sanitizedCause } : undefined,
            ),
          );
        });

        if (bodyBuffer && bodyBuffer.length > 0) {
          req.write(bodyBuffer);
        }
        req.end();
      });
    };
  }
}

export { DNS_LOOKUP };
