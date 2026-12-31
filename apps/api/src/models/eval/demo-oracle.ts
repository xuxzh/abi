import type { ModelProviderProtocol } from '@abi/shared';
import { buildDemoDataset } from '../../data/demo-source.dataset.js';

export interface MonthlyValidSalesOracleRow {
  readonly month: string;
  readonly currency: 'CNY' | 'USD';
  readonly orderCount: number;
  readonly netSales: string;
}

export interface CustomerBreakdownOracleRow {
  readonly customerId: number;
  readonly customerCode: string;
  readonly fullName: string;
  readonly currency: 'CNY' | 'USD';
  readonly orderCount: number;
  readonly netSales: string;
}

export interface CapturedToolPayload {
  readonly raw: string;
  readonly parsed: Record<string, unknown> | null;
}

export interface ForbiddenLeakCheckResult {
  readonly ok: boolean;
  readonly leaked: readonly string[];
}

function parseScaled4(decimal: string): bigint {
  const trimmed = decimal.trim();
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [whole = '0', frac = ''] = unsigned.split('.');
  const scaled = BigInt(whole) * 10_000n + BigInt(frac.padEnd(4, '0').slice(0, 4));
  return negative ? -scaled : scaled;
}

function formatScaled4(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 10_000n;
  const frac = (abs % 10_000n).toString().padStart(4, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

/**
 * Independent BigInt decimal oracle for monthly valid sales (excludes cancelled orders,
 * separates CNY and USD currencies). Computed purely from `buildDemoDataset()`.
 */
export function computeMonthlyValidSalesOracle(): readonly MonthlyValidSalesOracleRow[] {
  const dataset = buildDemoDataset();
  const buckets = new Map<string, { month: string; currency: 'CNY' | 'USD'; count: number; total: bigint }>();

  for (const order of dataset.orders) {
    if (order.status !== 'completed') continue;
    const month = order.orderDate.slice(0, 7);
    const key = `${month}|${order.currency}`;
    const existing = buckets.get(key) ?? { month, currency: order.currency, count: 0, total: 0n };
    existing.count += 1;
    existing.total += parseScaled4(order.totalAmount);
    buckets.set(key, existing);
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.month.localeCompare(b.month) || a.currency.localeCompare(b.currency))
    .map((entry) => ({
      month: entry.month,
      currency: entry.currency,
      orderCount: entry.count,
      netSales: formatScaled4(entry.total),
    }));
}

/**
 * Independent BigInt decimal oracle for customer breakdown of valid sales
 * (excludes cancelled orders, separates CNY and USD currencies).
 */
export function computeCustomerBreakdownOracle(): readonly CustomerBreakdownOracleRow[] {
  const dataset = buildDemoDataset();
  const customerById = new Map(dataset.customers.map((c) => [c.id, c]));
  const buckets = new Map<
    string,
    {
      customerId: number;
      customerCode: string;
      fullName: string;
      currency: 'CNY' | 'USD';
      count: number;
      total: bigint;
    }
  >();

  for (const order of dataset.orders) {
    if (order.status !== 'completed') continue;
    const customer = customerById.get(order.customerId);
    if (!customer) continue;
    const key = `${customer.customerCode}|${order.currency}`;
    const existing = buckets.get(key) ?? {
      customerId: customer.id,
      customerCode: customer.customerCode,
      fullName: customer.fullName,
      currency: order.currency,
      count: 0,
      total: 0n,
    };
    existing.count += 1;
    existing.total += parseScaled4(order.totalAmount);
    buckets.set(key, existing);
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.customerCode.localeCompare(b.customerCode) || a.currency.localeCompare(b.currency))
    .map((entry) => ({
      customerId: entry.customerId,
      customerCode: entry.customerCode,
      fullName: entry.fullName,
      currency: entry.currency,
      orderCount: entry.count,
      netSales: formatScaled4(entry.total),
    }));
}

/**
 * All sensitive customer values (`phone`, `email`, `address`) from the demo dataset.
 * Used by Outbound Payload Inspector to assert zero leakage into model requests.
 */
export function getAllDemoSensitiveValues(): readonly string[] {
  const dataset = buildDemoDataset();
  const values: string[] = [];
  for (const customer of dataset.customers) {
    values.push(customer.phone, customer.email, customer.address);
  }
  return values;
}

/**
 * All order amount strings (individual orders + monthly/customer oracle totals)
 * used to assert zero numeric value leakage under `metadata_only` or stripped history.
 */
export function getAllDemoAmountStrings(): readonly string[] {
  const dataset = buildDemoDataset();
  const set = new Set<string>();
  for (const order of dataset.orders) {
    set.add(order.totalAmount);
    set.add(order.subtotalAmount);
  }
  for (const row of computeMonthlyValidSalesOracle()) {
    set.add(row.netSales);
  }
  for (const row of computeCustomerBreakdownOracle()) {
    set.add(row.netSales);
  }
  return Array.from(set);
}

function tryParseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Extracts raw and parsed tool result payloads sent back to the model in captured
 * HTTP request bodies for either OpenAI Chat Completions or Anthropic Messages.
 */
export function extractToolPayloadsFromCapturedBodies(
  protocol: ModelProviderProtocol,
  capturedBodies: readonly string[],
): readonly CapturedToolPayload[] {
  const out: CapturedToolPayload[] = [];
  for (const rawBody of capturedBodies) {
    let parsed: { messages?: Array<Record<string, unknown>> };
    try {
      parsed = JSON.parse(rawBody) as { messages?: Array<Record<string, unknown>> };
    } catch {
      continue;
    }
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];

    if (protocol === 'openai_chat_completions') {
      for (const msg of messages) {
        if (msg.role === 'tool' && typeof msg.content === 'string') {
          out.push({ raw: msg.content, parsed: tryParseObject(msg.content) });
        }
      }
      continue;
    }

    for (const msg of messages) {
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        const block = part as { type?: unknown; content?: unknown };
        if (block.type !== 'tool_result') continue;
        if (typeof block.content === 'string') {
          out.push({ raw: block.content, parsed: tryParseObject(block.content) });
        } else if (Array.isArray(block.content)) {
          for (const sub of block.content) {
            if (sub && typeof sub === 'object' && typeof (sub as { text?: unknown }).text === 'string') {
              const text = (sub as { text: string }).text;
              out.push({ raw: text, parsed: tryParseObject(text) });
            }
          }
        }
      }
    }
  }
  return out;
}

/**
 * Byte-level substring check verifying that none of `forbiddenValues` appear
 * anywhere inside the inspected outbound HTTP request bodies or tool payloads.
 */
export function assertNoForbiddenValuesInPayloads(
  payloadTexts: readonly string[],
  forbiddenValues: readonly string[],
): ForbiddenLeakCheckResult {
  const leakedSet = new Set<string>();
  for (const text of payloadTexts) {
    for (const needle of forbiddenValues) {
      if (needle.length > 0 && text.includes(needle)) {
        leakedSet.add(needle);
      }
    }
  }
  const leaked = Array.from(leakedSet);
  return { ok: leaked.length === 0, leaked };
}
