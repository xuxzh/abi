import { describe, expect, it } from 'vitest';
import {
  addExactDecimalCosts,
  calculateEstimatedModelCost,
  summarizeModelCostsByCurrency,
} from './model-usage.service.js';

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

describe('addExactDecimalCosts', () => {
  it('sums exact 8-decimal strings without floating-point drift', () => {
    expect(addExactDecimalCosts(['0.00000001', '0.00000002', '0.10000000'])).toBe('0.10000003');
  });

  it('returns null when empty or when any entry is null (unknown cost)', () => {
    expect(addExactDecimalCosts([])).toBeNull();
    expect(addExactDecimalCosts(['0.00100000', null])).toBeNull();
    expect(addExactDecimalCosts([null])).toBeNull();
  });

  it('preserves explicit zero cost as 0.00000000', () => {
    expect(addExactDecimalCosts(['0', '0.00000000'])).toBe('0.00000000');
  });
});

describe('summarizeModelCostsByCurrency', () => {
  it('separates CNY and USD and distinguishes complete, partial, unknown, and explicit zero', () => {
    const summary = summarizeModelCostsByCurrency([
      { currency: 'CNY', estimatedCost: '0.00125000' },
      { currency: 'CNY', estimatedCost: '0.00275000' },
      { currency: 'USD', estimatedCost: '0.00500000' },
      { currency: 'USD', estimatedCost: null },
    ]);

    expect(summary).toEqual([
      {
        currency: 'CNY',
        totalCalls: 2,
        knownCostCalls: 2,
        unknownCostCalls: 0,
        completeness: 'complete',
        knownCost: '0.00400000',
        totalCost: '0.00400000',
      },
      {
        currency: 'USD',
        totalCalls: 2,
        knownCostCalls: 1,
        unknownCostCalls: 1,
        completeness: 'partial',
        knownCost: '0.00500000',
        totalCost: null,
      },
    ]);

    expect(
      summarizeModelCostsByCurrency([
        { currency: 'USD', estimatedCost: null },
        { currency: 'CNY', estimatedCost: '0.00000000' },
      ]),
    ).toEqual([
      {
        currency: 'CNY',
        totalCalls: 1,
        knownCostCalls: 1,
        unknownCostCalls: 0,
        completeness: 'complete',
        knownCost: '0.00000000',
        totalCost: '0.00000000',
      },
      {
        currency: 'USD',
        totalCalls: 1,
        knownCostCalls: 0,
        unknownCostCalls: 1,
        completeness: 'unknown',
        knownCost: null,
        totalCost: null,
      },
    ]);
  });
});
