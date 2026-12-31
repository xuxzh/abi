import { describe, expect, it } from 'vitest';
import { redactAuditDetail, redactSensitiveText, redactSensitiveValue } from './redact.js';

describe('core security redaction', () => {
  it('redacts sensitive text patterns including DB URLs, Bearer tokens, cookies, and authorization values', () => {
    const input =
      'postgresql://u:pw@host:5432/db Bearer jwt.part.sig password="abc" token=xyz secret:123 cookie=abi_refresh_token=rawval authorization: Basic dXNlcjpwYXNz';
    const redacted = redactSensitiveText(input);

    expect(redacted).not.toContain('pw@host');
    expect(redacted).not.toContain('jwt.part.sig');
    expect(redacted).not.toContain('"abc"');
    expect(redacted).not.toContain('xyz');
    expect(redacted).not.toContain('123');
    expect(redacted).not.toContain('rawval');
    expect(redacted).not.toContain('dXNlcjpwYXNz');
    expect(redacted).toContain('[REDACTED_DB_URL]');
    expect(redacted).toContain('Bearer [REDACTED]');
  });

  it('recursively redacts password, token, secret, authorization, and cookie fields in nested objects and arrays', () => {
    const payload = {
      username: 'alice',
      password: 'SuperSecretPassword1!',
      nested: {
        refreshToken: 'raw-refresh-token',
        access_token: 'raw-access-token',
        bootstrapToken: 'raw-bootstrap-token',
        clientSecret: 'raw-secret',
        headers: {
          Authorization: 'Bearer abc.def.ghi',
          Cookie: 'abi_refresh_token=secret-cookie',
          'set-cookie': ['abi_refresh_token=secret-cookie-2'],
        },
        note: 'connecting to postgresql://abi:secretpw@postgres:5432/abi',
      },
      items: [
        { token: 'item-token', label: 'visible' },
        { secretKey: 'item-secret', count: 2 },
      ],
      passwordPolicy: {
        minLength: 12,
        requireCharClasses: 3,
        forbiddenUsername: true,
      },
    };

    const redacted = redactAuditDetail(payload);
    const serialized = JSON.stringify(redacted);

    expect(serialized).not.toContain('SuperSecretPassword1!');
    expect(serialized).not.toContain('raw-refresh-token');
    expect(serialized).not.toContain('raw-access-token');
    expect(serialized).not.toContain('raw-bootstrap-token');
    expect(serialized).not.toContain('raw-secret');
    expect(serialized).not.toContain('abc.def.ghi');
    expect(serialized).not.toContain('secret-cookie');
    expect(serialized).not.toContain('secretpw');
    expect(serialized).not.toContain('item-token');
    expect(serialized).not.toContain('item-secret');

    expect(redacted).toMatchObject({
      username: 'alice',
      password: '[REDACTED]',
      nested: {
        refreshToken: '[REDACTED]',
        access_token: '[REDACTED]',
        bootstrapToken: '[REDACTED]',
        clientSecret: '[REDACTED]',
        headers: {
          Authorization: '[REDACTED]',
          Cookie: '[REDACTED]',
          'set-cookie': '[REDACTED]',
        },
        note: 'connecting to [REDACTED_DB_URL]',
      },
      items: [
        { token: '[REDACTED]', label: 'visible' },
        { secretKey: '[REDACTED]', count: 2 },
      ],
      passwordPolicy: {
        minLength: 12,
        requireCharClasses: 3,
        forbiddenUsername: true,
      },
    });
  });

  it('does not corrupt benign identifiers that merely end with sensitive substrings', () => {
    const input = 'messageKey:auth.invalidCredentials primaryKey=user_id monkey:banana';
    const redacted = redactSensitiveText(input);

    expect(redacted).toBe('messageKey:auth.invalidCredentials primaryKey=user_id monkey:banana');
  });

  it('handles circular references and null/undefined safely', () => {
    const circular: Record<string, unknown> = { ok: true, secret: 'hidden' };
    circular.self = circular;

    const result = redactSensitiveValue(circular) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.secret).toBe('[REDACTED]');
    expect(result.self).toBe('[CIRCULAR]');
    expect(redactAuditDetail(null)).toBeNull();
    expect(redactAuditDetail(undefined)).toBeNull();
  });
});
