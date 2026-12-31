import { describe, expect, it } from 'vitest';
import { SUPPORTED_LOCALES } from '@abi/shared';
import { WEB_I18N_NAMESPACES, WEB_I18N_RESOURCES } from './resources';

const LEGACY_NAMESPACES = ['report', 'board', 'dataset', 'menu', 'mom', 'translation'];

function collectLeafEntries(
  node: Record<string, unknown>,
  prefix = '',
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(node)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      entries.push([fullKey, value]);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      entries.push(...collectLeafEntries(value as Record<string, unknown>, fullKey));
    } else {
      throw new Error(`Invalid i18n value at "${fullKey}"`);
    }
  }
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function extractPlaceholders(text: string): string[] {
  const matches = text.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) ?? [];
  return matches.map((m) => m.replaceAll(/\s+/g, '')).sort();
}

describe('web i18n resources parity', () => {
  it('uses only canonical M1 namespaces with zero legacy namespaces', () => {
    expect(WEB_I18N_NAMESPACES).toEqual([
      'common',
      'auth',
      'shell',
      'users',
      'settings',
      'models',
      'dataSources',
      'sqlWorkbench',
      'conversations',
    ]);

    for (const locale of SUPPORTED_LOCALES) {
      const namespaces = Object.keys(WEB_I18N_RESOURCES[locale]).sort();
      expect(namespaces).toEqual([...WEB_I18N_NAMESPACES].sort());
      for (const legacy of LEGACY_NAMESPACES) {
        expect(namespaces).not.toContain(legacy);
      }
    }
  });

  it('maintains 100% key and placeholder parity between zh-CN and en across every namespace', () => {
    for (const ns of WEB_I18N_NAMESPACES) {
      const zhEntries = collectLeafEntries(WEB_I18N_RESOURCES['zh-CN'][ns]);
      const enEntries = collectLeafEntries(WEB_I18N_RESOURCES.en[ns]);

      expect(zhEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
      expect(zhEntries.length).toBeGreaterThan(0);

      for (let i = 0; i < zhEntries.length; i++) {
        const [key, zhValue] = zhEntries[i]!;
        const [, enValue] = enEntries[i]!;
        expect(zhValue.trim().length, `empty zh-CN value at ${ns}.${key}`).toBeGreaterThan(0);
        expect(enValue.trim().length, `empty en value at ${ns}.${key}`).toBeGreaterThan(0);
        expect(extractPlaceholders(zhValue), `placeholder mismatch at ${ns}.${key}`).toEqual(
          extractPlaceholders(enValue),
        );
      }
    }
  });
});
