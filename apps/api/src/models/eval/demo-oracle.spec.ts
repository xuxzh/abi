import { describe, expect, it } from 'vitest';
import {
  assertNoForbiddenValuesInPayloads,
  computeCustomerBreakdownOracle,
  computeMonthlyValidSalesOracle,
  extractToolPayloadsFromCapturedBodies,
  getAllDemoAmountStrings,
  getAllDemoSensitiveValues,
} from './demo-oracle.js';

describe('demo-oracle (independent BigInt decimal oracle)', () => {
  it('computes monthly valid sales excluding cancelled orders and separating CNY/USD with exact 4-decimal strings', () => {
    const rows = computeMonthlyValidSalesOracle();

    // 6 months (2026-07..2026-12) × 2 currencies (CNY, USD)
    expect(rows.length).toBeGreaterThanOrEqual(10);
    expect(rows.every((r) => r.currency === 'CNY' || r.currency === 'USD')).toBe(true);
    expect(rows.every((r) => /^\d+\.\d{4}$/.test(r.netSales))).toBe(true);
    expect(rows.every((r) => r.orderCount > 0)).toBe(true);

    // 36 orders total; indices i=4,9,14,19,24,29,34 (7 orders) are cancelled → 29 completed orders.
    const totalCompleted = rows.reduce((sum, r) => sum + r.orderCount, 0);
    expect(totalCompleted).toBe(29);

    // Order #1 (2026-07, USD, completed) is high-magnitude:
    // primary: 900 * 1500000.00 = 1350000000.0000
    // secondary (i=0, idx=3 Enterprise Cluster Node, qty=1, +0.1234): 1500000.1234
    // subtotal = 1351500000.1234, discount = 1234567.8900
    // total = 1350265432.2334
    // Order #4 (i=3, 2026-07, USD, completed): primaryIdx=3 (1500000.00) * qty=4 = 6000000.0000
    // Wait: exact total for 2026-07 USD must be > 1,350,000,000.0000 and end with .2334
    const julyUsd = rows.find((r) => r.month === '2026-07' && r.currency === 'USD');
    expect(julyUsd).toBeTruthy();
    expect(julyUsd!.orderCount).toBe(2);
    expect(julyUsd!.netSales).toBe('1356265432.2334');
  });

  it('computes customer breakdown oracle excluding cancelled orders and matching total sales by currency', () => {
    const monthly = computeMonthlyValidSalesOracle();
    const byCustomer = computeCustomerBreakdownOracle();

    expect(byCustomer.every((r) => /^\d+\.\d{4}$/.test(r.netSales))).toBe(true);
    expect(byCustomer.every((r) => r.customerCode.startsWith('CUST-'))).toBe(true);

    const sumScaled = (rows: ReadonlyArray<{ currency: string; netSales: string }>, currency: string) =>
      rows
        .filter((r) => r.currency === currency)
        .reduce((acc, r) => {
          const [w = '0', f = ''] = r.netSales.split('.');
          return acc + BigInt(w) * 10000n + BigInt(f.padEnd(4, '0'));
        }, 0n);

    expect(sumScaled(byCustomer, 'CNY')).toBe(sumScaled(monthly, 'CNY'));
    expect(sumScaled(byCustomer, 'USD')).toBe(sumScaled(monthly, 'USD'));
    expect(byCustomer.reduce((sum, r) => sum + r.orderCount, 0)).toBe(29);
  });

  it('exposes sensitive values and amount strings for byte-level outbound payload checks', () => {
    const sensitives = getAllDemoSensitiveValues();
    expect(sensitives.length).toBe(36); // 12 customers × (phone, email, address)
    expect(sensitives.some((v) => v.includes('@example.test'))).toBe(true);
    expect(sensitives.some((v) => v.startsWith('555-01'))).toBe(true);

    const amounts = getAllDemoAmountStrings();
    expect(amounts.length).toBeGreaterThan(29);
    expect(amounts).toContain('1350265432.2334');
  });
});

describe('outbound payload inspector', () => {
  it('extracts tool payloads from both OpenAI tool messages and Anthropic tool_result blocks', () => {
    const openAiBody = JSON.stringify({
      messages: [
        { role: 'user', content: 'monthly sales' },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: JSON.stringify({ resultId: 'r-1', egressDecision: 'metadata_only', rowCount: 12 }),
        },
      ],
    });
    const anthropicBody = JSON.stringify({
      messages: [
        { role: 'user', content: 'monthly sales' },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: [{ type: 'text', text: JSON.stringify({ resultId: 'r-2', egressDecision: 'metadata_only' }) }],
            },
          ],
        },
      ],
    });

    const oaiPayloads = extractToolPayloadsFromCapturedBodies('openai_chat_completions', [openAiBody]);
    expect(oaiPayloads).toHaveLength(1);
    expect(oaiPayloads[0]!.raw).toContain('metadata_only');
    expect(oaiPayloads[0]!.parsed?.resultId).toBe('r-1');

    const antPayloads = extractToolPayloadsFromCapturedBodies('anthropic_messages', [anthropicBody]);
    expect(antPayloads).toHaveLength(1);
    expect(antPayloads[0]!.raw).toContain('metadata_only');
    expect(antPayloads[0]!.parsed?.resultId).toBe('r-2');
  });

  it('detects forbidden business values leaked inside outbound payloads', () => {
    const clean = assertNoForbiddenValuesInPayloads(['{"resultId":"r-1","rowCount":12}'], [
      '1356265432.2334',
      'northstar.retail@example.test',
    ]);
    expect(clean.ok).toBe(true);
    expect(clean.leaked).toEqual([]);

    const leaked = assertNoForbiddenValuesInPayloads(
      ['{"rows":[["2026-07","USD","1356265432.2334"]]}'],
      ['1356265432.2334', 'northstar.retail@example.test'],
    );
    expect(leaked.ok).toBe(false);
    expect(leaked.leaked).toEqual(['1356265432.2334']);
  });
});
