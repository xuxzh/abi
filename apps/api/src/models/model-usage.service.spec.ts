import { describe, expect, it } from 'vitest';
import { calculateEstimatedModelCost } from './model-usage.service.js';

describe('calculateEstimatedModelCost', () => {
  it('returns null when usage is unavailable', () => {
    expect(
      calculateEstimatedModelCost({
        usageAvailable: false,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        inputPricePerMillion: '1.00',
        outputPricePerMillion: '2.00',
        cacheReadPricePerMillion: '0.50',
        cacheWritePricePerMillion: '1.25',
      }),
    ).toBeNull();
  });

  it('returns null when non-zero tokens have no configured unit price (never treats missing price as free)', () => {
    expect(
      calculateEstimatedModelCost({
        usageAvailable: true,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputPricePerMillion: '1.00',
        outputPricePerMillion: null,
        cacheReadPricePerMillion: null,
        cacheWritePricePerMillion: null,
      }),
    ).toBeNull();
  });

  it('computes exact zero only when unit price is explicitly configured as 0', () => {
    expect(
      calculateEstimatedModelCost({
        usageAvailable: true,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        inputPricePerMillion: '0',
        outputPricePerMillion: '0.00',
        cacheReadPricePerMillion: null,
        cacheWritePricePerMillion: null,
      }),
    ).toBe('0.00000000');
  });

  it('computes exact decimal cost across input, output, cache read, and cache write', () => {
    // 1000 * 2.50 / 1e6 = 0.00250000
    // 200  * 10.00 / 1e6 = 0.00200000
    // 400  * 0.25 / 1e6 = 0.00010000
    // 100  * 3.00 / 1e6 = 0.00030000
    // total = 0.00490000
    expect(
      calculateEstimatedModelCost({
        usageAvailable: true,
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 400,
        cacheWriteTokens: 100,
        inputPricePerMillion: '2.5',
        outputPricePerMillion: '10',
        cacheReadPricePerMillion: '0.25',
        cacheWritePricePerMillion: '3.0',
      }),
    ).toBe('0.00490000');
  });
});
