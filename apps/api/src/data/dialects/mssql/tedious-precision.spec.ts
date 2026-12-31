import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

type ReadValue = (
  buffer: Buffer,
  offset: number,
  metadata: unknown,
  options: unknown,
) => { value: unknown; offset: number };

const apiRequire = createRequire(import.meta.url);
const requireFromMssql = createRequire(apiRequire.resolve('mssql/package.json'));
const { readValue } = requireFromMssql('tedious/lib/value-parser') as {
  readValue: ReadValue;
};

const parserOptions = {
  useUTC: true,
  lowerCaseGuids: false,
  tdsVersion: '7_4',
  useColumnNames: false,
  columnNameReplacer: undefined,
  camelCaseColumns: false,
} as const;

function numericToken(
  value: bigint,
  byteLength: 4 | 8 | 12 | 16,
  positive = true,
): Buffer {
  const token = Buffer.alloc(byteLength + 2);
  token[0] = byteLength + 1;
  token[1] = positive ? 1 : 0;
  let remaining = value;
  for (let index = 0; index < byteLength; index += 1) {
    token[index + 2] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  expect(remaining).toBe(0n);
  return token;
}

describe('X05 patched tedious precision decoding', () => {
  it.each([
    ['DecimalN', 4, 123_456_789n, 4, '12345.6789'],
    ['NumericN', 8, 9_007_199_254_740_993n, 4, '900719925474.0993'],
    [
      'DecimalN',
      12,
      123_456_789_012_345_678_901_234n,
      4,
      '12345678901234567890.1234',
    ],
    [
      'NumericN',
      16,
      1_234_567_890_123_456_789_012_345_678_901_234n,
      4,
      '123456789012345678901234567890.1234',
    ],
    [
      'DecimalN',
      16,
      99_999_999_999_999_999_999_999_999_999_999_999_999n,
      10,
      '9999999999999999999999999999.9999999999',
    ],
  ] as const)(
    'decodes %s from a %i-byte TDS magnitude (scale=%i) without IEEE-754 rounding',
    (typeName, byteLength, unscaled, scale, expected) => {
      const token = numericToken(unscaled, byteLength);

      const result = readValue(
        token,
        0,
        {
          type: { name: typeName },
          precision: 38,
          scale,
        } as never,
        parserOptions as never,
      );

      expect(result.value).toBe(expected);
      expect(result.offset).toBe(token.length);
    },
  );

  it('preserves negative and zero fixed-point values', () => {
    const negative = readValue(
      numericToken(12_345n, 4, false),
      0,
      { type: { name: 'DecimalN' }, precision: 9, scale: 4 } as never,
      parserOptions as never,
    );
    const zero = readValue(
      numericToken(0n, 4),
      0,
      { type: { name: 'NumericN' }, precision: 9, scale: 4 } as never,
      parserOptions as never,
    );
    const whole = readValue(
      numericToken(987_654_321_098_765_432_109n, 12, false),
      0,
      { type: { name: 'DecimalN' }, precision: 38, scale: 0 } as never,
      parserOptions as never,
    );

    expect(negative.value).toBe('-1.2345');
    expect(zero.value).toBe('0.0000');
    expect(whole.value).toBe('-987654321098765432109');
  });

  it('preserves null numeric tokens', () => {
    const result = readValue(
      Buffer.from([0]),
      0,
      { type: { name: 'DecimalN' }, precision: 38, scale: 4 } as never,
      parserOptions as never,
    );

    expect(result).toMatchObject({ value: null, offset: 1 });
  });

  it('signals NotEnoughDataError on truncated streaming numeric tokens and retries cleanly', () => {
    const complete = numericToken(
      1_234_567_890_123_456_789_012_345_678_901_234n,
      16,
    );
    let thrown: unknown;

    try {
      readValue(
        complete.subarray(0, complete.length - 1),
        0,
        { type: { name: 'NumericN' }, precision: 38, scale: 4 } as never,
        parserOptions as never,
      );
    } catch (error) {
      thrown = error;
    }

    expect((thrown as Error | undefined)?.constructor.name).toBe('NotEnoughDataError');
    expect(
      readValue(
        complete,
        0,
        { type: { name: 'NumericN' }, precision: 38, scale: 4 } as never,
        parserOptions as never,
      ).value,
    ).toBe('123456789012345678901234567890.1234');
  });

  it('decodes MONEY positive max, negative min, and fractional negative extremes as exact strings', () => {
    const maxToken = Buffer.alloc(8);
    maxToken.writeInt32LE(0x7fffffff, 0);
    maxToken.writeUInt32LE(0xffffffff, 4);
    expect(
      readValue(maxToken, 0, { type: { name: 'Money' } } as never, parserOptions as never),
    ).toEqual({ value: '922337203685477.5807', offset: 8 });

    const minToken = Buffer.alloc(8);
    minToken.writeInt32LE(-2_147_483_648, 0);
    minToken.writeUInt32LE(0, 4);
    expect(
      readValue(minToken, 0, { type: { name: 'Money' } } as never, parserOptions as never),
    ).toEqual({ value: '-922337203685477.5808', offset: 8 });

    const tinyNeg = Buffer.alloc(8);
    tinyNeg.writeInt32LE(-1, 0);
    tinyNeg.writeUInt32LE(0xffffffff, 4);
    expect(
      readValue(tinyNeg, 0, { type: { name: 'Money' } } as never, parserOptions as never),
    ).toEqual({ value: '-0.0001', offset: 8 });
  });

  it('decodes negative and positive SMALLMONEY extremes without a Number round-trip', () => {
    const minToken = Buffer.alloc(4);
    minToken.writeInt32LE(-2_147_483_648);
    expect(
      readValue(minToken, 0, { type: { name: 'SmallMoney' } } as never, parserOptions as never),
    ).toEqual({ value: '-214748.3648', offset: 4 });

    const maxToken = Buffer.alloc(4);
    maxToken.writeInt32LE(2_147_483_647);
    expect(
      readValue(maxToken, 0, { type: { name: 'SmallMoney' } } as never, parserOptions as never),
    ).toEqual({ value: '214748.3647', offset: 4 });
  });
});
