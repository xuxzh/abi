import {
  isSensitiveColumnName,
  type ApprovedScopeColumnRef,
  type SnapshotTable,
} from '@abi/shared';

export const DEMO_SOURCE_NAME = 'ABI Demo Source';
export const DEMO_SOURCE_TABLES = ['customers', 'products', 'orders', 'order_items'] as const;
export const DEMO_SOURCE_EXCLUDED_SENSITIVE_COLUMNS: ReadonlySet<string> = new Set([
  'customers.phone',
  'customers.email',
  'customers.address',
]);

export interface DemoCustomerRow {
  readonly id: number;
  readonly customerCode: string;
  readonly fullName: string;
  readonly segment: 'enterprise' | 'mid_market' | 'smb';
  readonly region: 'east' | 'north' | 'south' | 'west';
  readonly phone: string;
  readonly email: string;
  readonly address: string;
  readonly createdAt: string;
}

export interface DemoProductRow {
  readonly id: number;
  readonly productCode: string;
  readonly name: string;
  readonly category: 'analytics' | 'infrastructure' | 'security' | 'services';
  readonly unitPrice: string;
  readonly active: boolean;
}

export interface DemoOrderRow {
  readonly id: number;
  readonly orderNo: string;
  readonly customerId: number;
  readonly orderDate: string;
  readonly status: 'completed' | 'cancelled';
  readonly subtotalAmount: string;
  readonly discountAmount: string;
  readonly totalAmount: string;
  readonly currency: 'CNY' | 'USD';
}

export interface DemoOrderItemRow {
  readonly id: number;
  readonly orderId: number;
  readonly productId: number;
  readonly quantity: number;
  readonly unitPrice: string;
  readonly lineAmount: string;
}

export interface DemoDataset {
  readonly customers: readonly DemoCustomerRow[];
  readonly products: readonly DemoProductRow[];
  readonly orders: readonly DemoOrderRow[];
  readonly orderItems: readonly DemoOrderItemRow[];
}

function formatScaled(value: bigint, scale: number): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const divisor = 10n ** BigInt(scale);
  const whole = abs / divisor;
  const frac = (abs % divisor).toString().padStart(scale, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

export function quotePgIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function buildDemoDataset(): DemoDataset {
  const segments: readonly DemoCustomerRow['segment'][] = ['enterprise', 'mid_market', 'smb'];
  const regions: readonly DemoCustomerRow['region'][] = ['east', 'north', 'south', 'west'];
  const customerNames = [
    'Northstar Retail',
    'Harbor Logistics',
    'Redwood Bio',
    'Summit Energy',
    'Crescent Health',
    'Pinecrest Media',
    'Silverline Tech',
    'Clearwater Foods',
    'Meridian Finance',
    'Ironwood Manufacturing',
    'Bluepeak Mobility',
    'Sunburst Education',
  ] as const;

  const customers: DemoCustomerRow[] = customerNames.map((fullName, idx) => {
    const id = idx + 1;
    const code = `CUST-${String(id).padStart(3, '0')}`;
    const slug = fullName.toLowerCase().replaceAll(' ', '.');
    return {
      id,
      customerCode: code,
      fullName,
      segment: segments[idx % segments.length]!,
      region: regions[idx % regions.length]!,
      phone: `555-01${String(id).padStart(2, '0')}`,
      email: `${slug}@example.test`,
      address: `${100 + id * 10} Demo Park Way, Suite ${id}00`,
      createdAt: `2026-0${Math.min(6, (idx % 6) + 1)}-${String((idx % 20) + 1).padStart(2, '0')}`,
    };
  });

  const productDefs: ReadonlyArray<{
    name: string;
    category: DemoProductRow['category'];
    priceScaled2: bigint;
    active: boolean;
  }> = [
    { name: 'BI Core Seat', category: 'analytics', priceScaled2: 49900n, active: true },
    { name: 'SQL Studio Pro', category: 'analytics', priceScaled2: 129950n, active: true },
    { name: 'Semantic Layer Pack', category: 'analytics', priceScaled2: 249900n, active: true },
    { name: 'Enterprise Cluster Node', category: 'infrastructure', priceScaled2: 150000000n, active: true },
    { name: 'Columnar Cache Add-on', category: 'infrastructure', priceScaled2: 450000n, active: true },
    { name: 'Read Replica Gateway', category: 'infrastructure', priceScaled2: 890000n, active: true },
    { name: 'Audit Vault Retention', category: 'security', priceScaled2: 199999n, active: true },
    { name: 'SSO SAML Connector', category: 'security', priceScaled2: 320075n, active: true },
    { name: 'Onboarding Workshop', category: 'services', priceScaled2: 750000n, active: true },
    { name: 'Legacy Report Bridge', category: 'services', priceScaled2: 250000n, active: false },
  ];

  const products: DemoProductRow[] = productDefs.map((def, idx) => ({
    id: idx + 1,
    productCode: `PRD-${String(idx + 1).padStart(3, '0')}`,
    name: def.name,
    category: def.category,
    unitPrice: formatScaled(def.priceScaled2, 2),
    active: def.active,
  }));

  const months = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'] as const;
  const orders: DemoOrderRow[] = [];
  const orderItems: DemoOrderItemRow[] = [];
  let nextItemId = 1;

  for (let i = 0; i < 36; i++) {
    const id = i + 1;
    const month = months[Math.floor(i / 6)]!;
    const day = String(((i % 6) * 4) + 2).padStart(2, '0');
    const orderDate = `${month}-${day}`;
    const customerId = (i % customers.length) + 1;
    const status: DemoOrderRow['status'] = i % 5 === 4 ? 'cancelled' : 'completed';
    const currency: DemoOrderRow['currency'] = i % 3 === 0 ? 'USD' : 'CNY';

    const primaryProductIdx = i === 0 ? 3 : i % products.length; // Order #1 uses Enterprise Cluster Node for high-magnitude exact decimal.
    const primaryQty = i === 0 ? 900 : (i % 4) + 1;
    const primaryDef = productDefs[primaryProductIdx]!;
    const primaryLineScaled4 = primaryDef.priceScaled2 * 100n * BigInt(primaryQty);

    orderItems.push({
      id: nextItemId++,
      orderId: id,
      productId: primaryProductIdx + 1,
      quantity: primaryQty,
      unitPrice: formatScaled(primaryDef.priceScaled2, 2),
      lineAmount: formatScaled(primaryLineScaled4, 4),
    });

    let subtotalScaled4 = primaryLineScaled4;

    if (i % 2 === 0) {
      const secondaryProductIdx = (i + 3) % products.length;
      const secondaryQty = (i % 3) + 1;
      const secondaryDef = productDefs[secondaryProductIdx]!;
      // Add deterministic fractional 4-decimal line amount on every other even order
      // so high-precision decimal serialization is exercised end-to-end.
      const extraFrac = i % 4 === 0 ? 1234n : 0n;
      const secondaryLineScaled4 =
        secondaryDef.priceScaled2 * 100n * BigInt(secondaryQty) + extraFrac;
      orderItems.push({
        id: nextItemId++,
        orderId: id,
        productId: secondaryProductIdx + 1,
        quantity: secondaryQty,
        unitPrice: formatScaled(secondaryDef.priceScaled2, 2),
        lineAmount: formatScaled(secondaryLineScaled4, 4),
      });
      subtotalScaled4 += secondaryLineScaled4;
    }

    const discountScaled4 =
      i === 0 ? 12345678900n : i % 3 === 1 ? 15025n : 0n;
    const safeDiscountScaled4 =
      discountScaled4 < subtotalScaled4 ? discountScaled4 : 0n;
    const totalScaled4 = subtotalScaled4 - safeDiscountScaled4;

    orders.push({
      id,
      orderNo: `ORD-${month.replace('-', '')}-${String(id).padStart(3, '0')}`,
      customerId,
      orderDate,
      status,
      subtotalAmount: formatScaled(subtotalScaled4, 4),
      discountAmount: formatScaled(safeDiscountScaled4, 4),
      totalAmount: formatScaled(totalScaled4, 4),
      currency,
    });
  }

  return { customers, products, orders, orderItems };
}

export interface DemoScopeSelection {
  readonly approvedColumns: ApprovedScopeColumnRef[];
  readonly excludedColumns: ApprovedScopeColumnRef[];
}

export function selectDefaultDemoApprovedColumns(
  tables: readonly SnapshotTable[],
): DemoScopeSelection {
  const approvedColumns: ApprovedScopeColumnRef[] = [];
  const excludedColumns: ApprovedScopeColumnRef[] = [];

  for (const table of tables) {
    for (const column of table.columns) {
      const ref: ApprovedScopeColumnRef = {
        database: table.database,
        schema: table.schema,
        table: table.name,
        column: column.name,
      };
      const key = `${table.name}.${column.name}`;
      if (DEMO_SOURCE_EXCLUDED_SENSITIVE_COLUMNS.has(key) || isSensitiveColumnName(column.name)) {
        excludedColumns.push(ref);
      } else {
        approvedColumns.push(ref);
      }
    }
  }

  return { approvedColumns, excludedColumns };
}

export const DEMO_SCHEMA_DDL_SQL = `
CREATE TABLE public.customers (
  id INTEGER PRIMARY KEY,
  customer_code VARCHAR(32) NOT NULL UNIQUE,
  full_name VARCHAR(100) NOT NULL,
  segment VARCHAR(32) NOT NULL,
  region VARCHAR(32) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  email VARCHAR(128) NOT NULL,
  address VARCHAR(255) NOT NULL,
  created_at DATE NOT NULL
);

CREATE TABLE public.products (
  id INTEGER PRIMARY KEY,
  product_code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  category VARCHAR(64) NOT NULL,
  unit_price NUMERIC(18, 2) NOT NULL,
  active BOOLEAN NOT NULL
);

CREATE TABLE public.orders (
  id INTEGER PRIMARY KEY,
  order_no VARCHAR(32) NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL REFERENCES public.customers(id),
  order_date DATE NOT NULL,
  status VARCHAR(16) NOT NULL CHECK (status IN ('completed', 'cancelled')),
  subtotal_amount NUMERIC(20, 4) NOT NULL,
  discount_amount NUMERIC(20, 4) NOT NULL,
  total_amount NUMERIC(20, 4) NOT NULL,
  currency CHAR(3) NOT NULL
);

CREATE TABLE public.order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES public.orders(id),
  product_id INTEGER NOT NULL REFERENCES public.products(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(18, 2) NOT NULL,
  line_amount NUMERIC(20, 4) NOT NULL
);
`;

export const DEMO_DROP_TABLES_SQL =
  'DROP TABLE IF EXISTS public.order_items, public.orders, public.products, public.customers';
