import { lookup as dnsLookupPromise } from 'node:dns/promises';
import { isIP } from 'node:net';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';

export interface DnsLookupAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookup = (hostname: string) => Promise<readonly DnsLookupAddress[]>;

export const DNS_LOOKUP = Symbol('DNS_LOOKUP');

export const defaultDnsLookup: DnsLookup = async (hostname: string) => {
  const results = await dnsLookupPromise(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
};

export type IpClassification = 'allowed' | 'loopback' | 'blocked';

export interface ConnectionTargetInput {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly defaultSchema?: string | null;
  readonly username: string;
}

export interface ValidatedConnectionTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly resolvedAddresses: readonly DnsLookupAddress[];
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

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

function classifyIpv4(octets: [number, number, number, number]): IpClassification {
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
  return 'allowed';
}

function expandIpv6Hextets(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0] ?? raw;
  const lower = withoutZone.toLowerCase();

  // Convert trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) to two hex groups.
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

function normalizeIpForComparison(ip: string): string {
  const trimmed = ip.trim().toLowerCase().split('%')[0] ?? ip.trim().toLowerCase();
  const family = isIP(trimmed);
  if (family === 4) return trimmed;
  if (family === 6) {
    const hextets = expandIpv6Hextets(trimmed);
    if (!hextets) return trimmed;
    // Unwrap IPv4-mapped IPv6 ::ffff:a.b.c.d so comparisons align with IPv4.
    const isV4Mapped =
      hextets[0] === 0 &&
      hextets[1] === 0 &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      hextets[5] === 0xffff;
    if (isV4Mapped) {
      const a = (hextets[6]! >> 8) & 0xff;
      const b = hextets[6]! & 0xff;
      const c = (hextets[7]! >> 8) & 0xff;
      const d = hextets[7]! & 0xff;
      return `${a}.${b}.${c}.${d}`;
    }
    return hextets.map((h) => h.toString(16)).join(':');
  }
  return trimmed;
}

export function classifyIpAddress(rawIp: string): IpClassification {
  const trimmed = rawIp.trim().split('%')[0] ?? rawIp.trim();
  const family = isIP(trimmed);
  if (family === 4) {
    const octets = parseIpv4Octets(trimmed);
    return octets ? classifyIpv4(octets) : 'blocked';
  }
  if (family === 6) {
    const hextets = expandIpv6Hextets(trimmed);
    if (!hextets) return 'blocked';

    const allZero = hextets.every((h) => h === 0);
    // ::/128 (unspecified)
    if (allZero) return 'blocked';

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

    return 'allowed';
  }
  return 'blocked';
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, '');
  return lower === 'localhost' || lower.endsWith('.localhost');
}

export function assertSafeConnectionFields(input: ConnectionTargetInput): void {
  const host = input.host.trim();
  const database = input.database.trim();
  const username = input.username.trim();
  const defaultSchema = input.defaultSchema?.trim();

  if (
    !host ||
    host.length > 253 ||
    CONTROL_CHAR_REGEX.test(host) ||
    host.includes('://') ||
    /[\s;?#@/\\]/.test(host)
  ) {
    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      messageKey: 'dataSource.invalidConnectionConfig',
    });
  }

  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      messageKey: 'dataSource.invalidConnectionConfig',
    });
  }

  if (
    !database ||
    database.length > 128 ||
    CONTROL_CHAR_REGEX.test(database) ||
    database.includes('://') ||
    /[;?#]/.test(database)
  ) {
    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      messageKey: 'dataSource.invalidConnectionConfig',
    });
  }

  if (
    !username ||
    username.length > 128 ||
    CONTROL_CHAR_REGEX.test(username) ||
    /[;?]/.test(username)
  ) {
    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      messageKey: 'dataSource.invalidConnectionConfig',
    });
  }

  if (defaultSchema !== undefined && defaultSchema.length > 0) {
    if (defaultSchema.length > 128 || CONTROL_CHAR_REGEX.test(defaultSchema) || /[;?#]/.test(defaultSchema)) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'dataSource.invalidConnectionConfig',
      });
    }
  }
}

interface PlatformDbTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
}

function parsePlatformDbTarget(platformDbUrl: string): PlatformDbTarget | null {
  try {
    const parsed = new URL(platformDbUrl);
    const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')).trim();
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').trim().toLowerCase();
    if (!host || !database || Number.isNaN(port)) return null;
    return { host, port, database };
  } catch {
    return null;
  }
}

@Injectable()
export class ConnectionSecurityGuardService {
  private readonly platformDbTarget: PlatformDbTarget | null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DNS_LOOKUP) private readonly dnsLookup: DnsLookup = defaultDnsLookup,
  ) {
    this.platformDbTarget = parsePlatformDbTarget(config.platformDbUrl);
  }

  async validateTarget(input: ConnectionTargetInput): Promise<ValidatedConnectionTarget> {
    assertSafeConnectionFields(input);

    const rawHost = input.host.trim();
    const unbracketedHost = rawHost.replace(/^\[|\]$/g, '');
    const lowerHost = unbracketedHost.toLowerCase();
    const database = input.database.trim();

    if (this.config.nodeEnv === 'production' && isLoopbackHostname(lowerHost)) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'dataSource.loopbackBlocked',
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
          messageKey: 'dataSource.connectionFailed',
        });
      }
      if (resolvedAddresses.length === 0) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'dataSource.connectionFailed',
        });
      }
    }

    for (const entry of resolvedAddresses) {
      const classification = classifyIpAddress(entry.address);
      if (classification === 'blocked') {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'dataSource.hostBlocked',
        });
      }
      if (classification === 'loopback' && this.config.nodeEnv === 'production') {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'dataSource.loopbackBlocked',
        });
      }
    }

    await this.assertNotPlatformDatabase(lowerHost, input.port, database, resolvedAddresses);

    return {
      host: rawHost,
      port: input.port,
      database,
      resolvedAddresses,
    };
  }

  private async assertNotPlatformDatabase(
    lowerHost: string,
    port: number,
    database: string,
    candidateAddresses: readonly DnsLookupAddress[],
  ): Promise<void> {
    const platform = this.platformDbTarget;
    if (!platform) return;
    if (port !== platform.port) return;
    if (database.toLowerCase() !== platform.database.toLowerCase()) return;

    const normalizedCandidateHost = normalizeIpForComparison(lowerHost);
    const normalizedPlatformHost = normalizeIpForComparison(platform.host);
    if (normalizedCandidateHost === normalizedPlatformHost) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'dataSource.selfConnectBlocked',
      });
    }

    const candidateIps = new Set(candidateAddresses.map((a) => normalizeIpForComparison(a.address)));
    let platformIps: readonly DnsLookupAddress[] = [];
    const platformLiteralFamily = isIP(platform.host);
    if (platformLiteralFamily === 4 || platformLiteralFamily === 6) {
      platformIps = [{ address: platform.host, family: platformLiteralFamily }];
    } else {
      try {
        platformIps = await this.dnsLookup(platform.host);
      } catch {
        // Unable to resolve platform hostname in this environment; host equality already checked.
        platformIps = [];
      }
    }

    for (const pIp of platformIps) {
      if (candidateIps.has(normalizeIpForComparison(pIp.address))) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'dataSource.selfConnectBlocked',
        });
      }
    }
  }
}
