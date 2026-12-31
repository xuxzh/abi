export function redactSensitiveText(input: string): string {
  return input
    .replace(/\b(?:postgres(?:ql)?|mysql|mssql|sqlserver|dm|oracle):\/\/[^\s"'<>]+/gi, '[REDACTED_DB_URL]')
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(
      /(password|secret|token|key)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]',
    );
}
