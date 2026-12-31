import { describe, expect, it } from 'vitest';
import {
  POSTGRES_PLATFORM_MAJOR_VERSION,
  isExpectedPostgresPlatformMajor,
  parsePostgresMajorVersion,
} from '../postgres.js';

describe('@abi/shared postgres platform version contracts', () => {
  it('expects PostgreSQL major version 18', () => {
    expect(POSTGRES_PLATFORM_MAJOR_VERSION).toBe(18);
    expect(isExpectedPostgresPlatformMajor(18)).toBe(true);
    expect(isExpectedPostgresPlatformMajor('18.1 (Debian 18.1-1.pgdg12+1)')).toBe(true);
    expect(isExpectedPostgresPlatformMajor('17.4')).toBe(false);
    expect(isExpectedPostgresPlatformMajor(16)).toBe(false);
    expect(isExpectedPostgresPlatformMajor('invalid')).toBe(false);
  });

  it('parses leading major versions strictly', () => {
    expect(parsePostgresMajorVersion('18.0')).toBe(18);
    expect(parsePostgresMajorVersion(' 18 ')).toBe(18);
    expect(parsePostgresMajorVersion('PostgreSQL 18.1')).toBeNull();
    expect(parsePostgresMajorVersion('')).toBeNull();
  });
});
