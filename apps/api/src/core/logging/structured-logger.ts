import { redactSensitiveText, redactSensitiveValue } from '../security/redact.js';

export type LogLevel = 'info' | 'warn' | 'error';

export function emitStructuredLog(
  level: LogLevel,
  context: string,
  message: string,
  meta?: Record<string, unknown>,
): void {
  const record: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    context,
    message: redactSensitiveText(message),
    ...(meta ? { meta: redactSensitiveValue(meta) } : {}),
  };
  const line = `${JSON.stringify(record)}\n`;
  if (level === 'error') {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
  }
}
