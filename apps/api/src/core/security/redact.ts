const REDACTED = '[REDACTED]';
const MAX_REDACTION_DEPTH = 16;

const SAFE_CONFIG_KEYS = new Set(['passwordpolicy', 'security.passwordpolicy']);

const SENSITIVE_KEY_PATTERN =
  /(?:password|passwd|pwd|token|secret|authorization|cookie|set-cookie|apikey|api_key|privatekey|private_key|accesskey|access_key|credential)/i;

export function isSensitiveFieldName(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  if (SAFE_CONFIG_KEYS.has(normalized)) {
    return false;
  }
  const compact = normalized.replaceAll(/[\s_-]/g, '');
  if (SAFE_CONFIG_KEYS.has(compact)) {
    return false;
  }
  return SENSITIVE_KEY_PATTERN.test(normalized) || SENSITIVE_KEY_PATTERN.test(compact);
}

export function redactSensitiveText(input: string): string {
  return input
    .replace(/\b(?:postgres(?:ql)?|mysql|mssql|sqlserver|dm|oracle):\/\/[^\s"'<>]+/gi, '[REDACTED_DB_URL]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, '$1 [REDACTED]')
    .replace(
      /\b(authorization)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\r\n,;]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(
      /\b(set-cookie|cookie)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(
      /\b(password|passwd|secret|token|key)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]',
    );
}

export function redactSensitiveValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth: number = 0,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (depth >= MAX_REDACTION_DEPTH) {
    return '[MAX_DEPTH]';
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSensitiveValue(item, seen, depth + 1));
    }

    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveFieldName(key)) {
        result[key] = REDACTED;
      } else {
        result[key] = redactSensitiveValue(entry, seen, depth + 1);
      }
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function redactAuditDetail(
  detail: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!detail) {
    return null;
  }
  const redacted = redactSensitiveValue(detail);
  return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : null;
}
