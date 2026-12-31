export const POSTGRES_PLATFORM_MAJOR_VERSION = 18;

const LEADING_MAJOR_PATTERN = /^\s*(\d+)(?:[.\s]|$)/;

export function parsePostgresMajorVersion(version: string): number | null {
  const match = LEADING_MAJOR_PATTERN.exec(version);
  if (!match) return null;
  const raw = match[1];
  if (raw === undefined) return null;
  const major = Number.parseInt(raw, 10);
  return Number.isSafeInteger(major) && major >= 0 ? major : null;
}

export function isExpectedPostgresPlatformMajor(value: string | number): boolean {
  const major = typeof value === 'number' ? value : parsePostgresMajorVersion(value);
  return major !== null && Number.isSafeInteger(major) && major === POSTGRES_PLATFORM_MAJOR_VERSION;
}
