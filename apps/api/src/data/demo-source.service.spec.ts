import { describe, expect, it } from 'vitest';
import {
  DEMO_SOURCE_EXCLUDED_SENSITIVE_COLUMNS,
  DEMO_SOURCE_TABLES,
  buildDemoDataset,
  selectDefaultDemoApprovedColumns,
} from './demo-source.dataset.js';

describe('demo-source deterministic dataset', () => {
  it('generates deterministic customers, products, orders (cross-month, completed/cancelled, high-precision), and consistent order_items', () => {
    const first = buildDemoDataset();
    const second = buildDemoDataset();
    expect(second).toEqual(first);

    expect(DEMO_SOURCE_TABLES).toEqual(['customers', 'products', 'orders', 'order_items']);
    expect(first.customers.length).toBe(12);
    expect(first.products.length).toBe(10);
    expect(first.orders.length).toBe(36);
    expect(first.orderItems.length).toBeGreaterThanOrEqual(36);

    const statuses = new Set(first.orders.map((order) => order.status));
    expect(statuses).toEqual(new Set(['completed', 'cancelled']));

    const months = new Set(first.orders.map((order) => order.orderDate.slice(0, 7)));
    expect(months.size).toBeGreaterThanOrEqual(6);

    // High-precision NUMERIC(20,4) check: at least one order carries 4 non-zero decimal digits
    // and at least one carries a large multi-million/billion exact amount.
    expect(first.orders.some((o) => /\.\d{3}[1-9]$/.test(o.totalAmount))).toBe(true);
    expect(first.orders.some((o) => o.totalAmount.split('.')[0]!.length >= 10)).toBe(true);

    // Verify order totals match the exact sum of line items minus discount using scaled BigInt.
    const toScaled = (decimal: string): bigint => {
      const [whole, frac = ''] = decimal.split('.');
      return BigInt(whole!) * 10000n + BigInt(frac.padEnd(4, '0'));
    };
    const itemsByOrder = new Map<number, bigint>();
    for (const item of first.orderItems) {
      itemsByOrder.set(item.orderId, (itemsByOrder.get(item.orderId) ?? 0n) + toScaled(item.lineAmount));
    }
    for (const order of first.orders) {
      expect(itemsByOrder.get(order.id)).toBe(toScaled(order.subtotalAmount));
      expect(toScaled(order.totalAmount)).toBe(
        toScaled(order.subtotalAmount) - toScaled(order.discountAmount),
      );
    }
  });

  it('excludes customers.{phone,email,address} from default approved columns', () => {
    const selection = selectDefaultDemoApprovedColumns([
      {
        database: 'abi_demo',
        schema: 'public',
        name: 'customers',
        type: 'table',
        columns: [
          { name: 'id', dataType: 'integer', nullable: false },
          { name: 'customer_code', dataType: 'character varying', nullable: false },
          { name: 'full_name', dataType: 'character varying', nullable: false },
          { name: 'segment', dataType: 'character varying', nullable: false },
          { name: 'region', dataType: 'character varying', nullable: false },
          { name: 'phone', dataType: 'character varying', nullable: false },
          { name: 'email', dataType: 'character varying', nullable: false },
          { name: 'address', dataType: 'character varying', nullable: false },
          { name: 'created_at', dataType: 'date', nullable: false },
        ],
      },
      {
        database: 'abi_demo',
        schema: 'public',
        name: 'orders',
        type: 'table',
        columns: [
          { name: 'id', dataType: 'integer', nullable: false },
          { name: 'total_amount', dataType: 'numeric', nullable: false },
        ],
      },
    ]);

    expect(DEMO_SOURCE_EXCLUDED_SENSITIVE_COLUMNS).toEqual(
      new Set(['customers.phone', 'customers.email', 'customers.address']),
    );
    expect(selection.excludedColumns.map((c) => `${c.table}.${c.column}`).sort()).toEqual([
      'customers.address',
      'customers.email',
      'customers.phone',
    ]);
    expect(selection.approvedColumns.map((c) => `${c.table}.${c.column}`)).toEqual([
      'customers.id',
      'customers.customer_code',
      'customers.full_name',
      'customers.segment',
      'customers.region',
      'customers.created_at',
      'orders.id',
      'orders.total_amount',
    ]);
  });
});
