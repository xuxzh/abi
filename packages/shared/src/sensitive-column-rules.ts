/**
 * Sensitive column naming heuristic patterns (single source of truth).
 *
 * Used to highlight sensitive columns and skip them by default during
 * Approved Scope "select all" in the admin UI. Never replaces explicit
 * Approved Scope authorization.
 */
export const SENSITIVE_COLUMN_PATTERN_SOURCES = [
  'pass(word|wd)?',
  'secret',
  'token',
  'credential',
  'private[_-]?key',
  'salt',
  'signature',
  'id[_-]?card',
  'identity',
  'ssn',
  'phone',
  'mobile',
  'email',
  'address',
] as const;

export const SENSITIVE_COLUMN_PATTERNS: readonly RegExp[] = SENSITIVE_COLUMN_PATTERN_SOURCES.map(
  (source) => new RegExp(source, 'i'),
);

export function isSensitiveColumnName(name: string): boolean {
  return SENSITIVE_COLUMN_PATTERNS.some((pattern) => pattern.test(name));
}
