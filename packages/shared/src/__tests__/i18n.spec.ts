import { describe, expect, it } from 'vitest';
import { ApiErrorCodeSchema } from '../http.js';
import {
  DEFAULT_LOCALE,
  SHARED_MESSAGES,
  SUPPORTED_LOCALES,
  getDefaultErrorMessage,
  normalizeLocale,
  parseAcceptLanguage,
  resolveLocale,
  translateSharedMessage,
} from '../i18n.js';

describe('@abi/shared i18n contracts and parity', () => {
  it('normalizes supported locale tags and rejects unknown ones', () => {
    expect(SUPPORTED_LOCALES).toEqual(['zh-CN', 'en']);
    expect(DEFAULT_LOCALE).toBe('zh-CN');

    expect(normalizeLocale('zh')).toBe('zh-CN');
    expect(normalizeLocale('zh-CN')).toBe('zh-CN');
    expect(normalizeLocale('zh-Hans-CN')).toBe('zh-CN');
    expect(normalizeLocale('zh_TW')).toBe('zh-CN');
    expect(normalizeLocale('en')).toBe('en');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('EN-gb')).toBe('en');
    expect(normalizeLocale('fr-FR')).toBeNull();
    expect(normalizeLocale('')).toBeNull();
    expect(normalizeLocale(null)).toBeNull();
  });

  it('parses Accept-Language respecting q-weights', () => {
    expect(parseAcceptLanguage('en-US,en;q=0.9,zh-CN;q=0.8')).toBe('en');
    expect(parseAcceptLanguage('fr-FR;q=1.0, zh-Hans;q=0.7, en;q=0.5')).toBe('zh-CN');
    expect(parseAcceptLanguage('ja-JP;q=0.9, en-GB;q=0.8')).toBe('en');
    expect(parseAcceptLanguage('de-DE,fr-FR;q=0.8')).toBeNull();
    expect(parseAcceptLanguage(undefined)).toBeNull();
  });

  it('resolves locale in strict priority: userLocale > acceptLanguage > instanceDefaultLocale > zh-CN', () => {
    expect(
      resolveLocale({
        userLocale: 'en',
        acceptLanguage: 'zh-CN',
        instanceDefaultLocale: 'zh-CN',
      }),
    ).toBe('en');

    expect(
      resolveLocale({
        userLocale: null,
        acceptLanguage: 'en-US,en;q=0.9',
        instanceDefaultLocale: 'zh-CN',
      }),
    ).toBe('en');

    expect(
      resolveLocale({
        userLocale: null,
        acceptLanguage: 'ja-JP',
        instanceDefaultLocale: 'en',
      }),
    ).toBe('en');

    expect(resolveLocale({})).toBe('zh-CN');
  });

  it('maintains 100% key parity between zh-CN and en shared dictionaries with no legacy namespaces', () => {
    const zhKeys = Object.keys(SHARED_MESSAGES['zh-CN']).sort();
    const enKeys = Object.keys(SHARED_MESSAGES.en).sort();

    expect(zhKeys).toEqual(enKeys);
    expect(zhKeys.length).toBeGreaterThan(0);

    for (const key of zhKeys) {
      expect(SHARED_MESSAGES['zh-CN'][key]?.trim().length).toBeGreaterThan(0);
      expect(SHARED_MESSAGES.en[key]?.trim().length).toBeGreaterThan(0);
      expect(key).not.toMatch(/^(report|board|dataset|menu|mom)\./i);
    }

    for (const errorCode of ApiErrorCodeSchema.options) {
      expect(getDefaultErrorMessage('zh-CN', errorCode)).toBeTruthy();
      expect(getDefaultErrorMessage('en', errorCode)).toBeTruthy();
      expect(getDefaultErrorMessage('zh-CN', errorCode)).not.toBe(
        getDefaultErrorMessage('en', errorCode),
      );
    }

    expect(translateSharedMessage('en', 'error.NOT_FOUND')).toBe('Resource not found');
    expect(translateSharedMessage('zh-CN', 'error.NOT_FOUND')).toBe('请求的资源不存在');
    expect(translateSharedMessage('en', 'unknown.key', 'Fallback')).toBe('Fallback');
  });
});
