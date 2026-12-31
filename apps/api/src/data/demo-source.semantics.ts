import type {
  SemanticColumnEnumValue,
  SemanticColumnRef,
  SemanticColumnRole,
  SemanticRelationCardinality,
  SemanticRelationJoinType,
  SemanticTermKind,
} from '@abi/shared';

export interface DemoSemanticTableSeed {
  readonly database: string;
  readonly schema: string;
  readonly table: string;
  readonly displayName: string;
  readonly description: string;
  readonly aliases: readonly string[];
}

export interface DemoSemanticColumnSeed {
  readonly database: string;
  readonly schema: string;
  readonly table: string;
  readonly column: string;
  readonly displayName: string;
  readonly description: string;
  readonly aliases: readonly string[];
  readonly semanticRole: SemanticColumnRole | null;
  readonly unit: string | null;
  readonly enumValues: readonly SemanticColumnEnumValue[];
}

export interface DemoSemanticRelationSeed {
  readonly source: SemanticColumnRef;
  readonly target: SemanticColumnRef;
  readonly joinType: SemanticRelationJoinType;
  readonly cardinality: SemanticRelationCardinality;
  readonly description: string;
}

export interface DemoSemanticTermSeed {
  readonly kind: SemanticTermKind;
  readonly code: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly definition: string;
  readonly filterSql: string | null;
  readonly aggregationSql: string | null;
  readonly referencedColumns: readonly SemanticColumnRef[];
  readonly unit: string | null;
  readonly currencyNote: string | null;
}

export interface DemoSemanticSeedBundle {
  readonly tables: readonly DemoSemanticTableSeed[];
  readonly columns: readonly DemoSemanticColumnSeed[];
  readonly relations: readonly DemoSemanticRelationSeed[];
  readonly terms: readonly DemoSemanticTermSeed[];
}

/**
 * Deterministic confirmed sample semantics for the isolated Demo Source (`abi_demo`).
 * Strictly omits `customers.{phone,email,address}` which remain excluded from default Approved Scope.
 */
export function buildDemoSemanticSeed(database: string, schema = 'public'): DemoSemanticSeedBundle {
  const ref = (table: string, column: string): SemanticColumnRef => ({
    database,
    schema,
    table,
    column,
  });

  const tables: DemoSemanticTableSeed[] = [
    {
      database,
      schema,
      table: 'customers',
      displayName: '客户',
      description: '企业客户主数据表，记录客户编码、名称、层级、所属区域及注册日期。',
      aliases: ['customer', '客户表', '企业客户'],
    },
    {
      database,
      schema,
      table: 'products',
      displayName: '产品',
      description: '平台销售产品目录，记录产品分类、标准单价与在售状态。',
      aliases: ['product', '商品', '产品表'],
    },
    {
      database,
      schema,
      table: 'orders',
      displayName: '订单',
      description: '交易订单主表，记录订单日期、状态、金额拆分与币种（CNY/USD）。',
      aliases: ['order', '订单表', '销售订单'],
    },
    {
      database,
      schema,
      table: 'order_items',
      displayName: '订单明细',
      description: '订单商品行明细表，记录每个订单购买的产品、数量、单价与行金额。',
      aliases: ['order_item', '订单行', '明细表'],
    },
  ];

  const columns: DemoSemanticColumnSeed[] = [
    {
      database,
      schema,
      table: 'customers',
      column: 'id',
      displayName: '客户ID',
      description: '客户主键标识。',
      aliases: ['customer_id'],
      semanticRole: 'identifier',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'customers',
      column: 'customer_code',
      displayName: '客户编码',
      description: '客户唯一业务编码（如 CUST-001）。',
      aliases: ['客户编号'],
      semanticRole: 'identifier',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'customers',
      column: 'full_name',
      displayName: '客户名称',
      description: '客户企业全称。',
      aliases: ['公司名称', '客户名'],
      semanticRole: 'dimension',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'customers',
      column: 'segment',
      displayName: '客户层级',
      description: '客户规模分层。',
      aliases: ['客群', '客户分段'],
      semanticRole: 'dimension',
      unit: null,
      enumValues: [
        { value: 'enterprise', label: '大型企业' },
        { value: 'mid_market', label: '中型企业' },
        { value: 'smb', label: '中小企业' },
      ],
    },
    {
      database,
      schema,
      table: 'customers',
      column: 'region',
      displayName: '所属区域',
      description: '客户归属业务大区。',
      aliases: ['大区', '区域'],
      semanticRole: 'dimension',
      unit: null,
      enumValues: [
        { value: 'east', label: '华东' },
        { value: 'north', label: '华北' },
        { value: 'south', label: '华南' },
        { value: 'west', label: '西部' },
      ],
    },
    {
      database,
      schema,
      table: 'customers',
      column: 'created_at',
      displayName: '客户创建日期',
      description: '客户档案建立日期。',
      aliases: ['注册日期'],
      semanticRole: 'time',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'products',
      column: 'id',
      displayName: '产品ID',
      description: '产品主键标识。',
      aliases: ['product_id'],
      semanticRole: 'identifier',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'products',
      column: 'name',
      displayName: '产品名称',
      description: '产品标准名称。',
      aliases: ['商品名'],
      semanticRole: 'dimension',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'products',
      column: 'category',
      displayName: '产品分类',
      description: '产品所属业务线分类。',
      aliases: ['品类', '产品类别'],
      semanticRole: 'dimension',
      unit: null,
      enumValues: [
        { value: 'analytics', label: '数据分析' },
        { value: 'infrastructure', label: '基础设施' },
        { value: 'security', label: '安全合规' },
        { value: 'services', label: '专业服务' },
      ],
    },
    {
      database,
      schema,
      table: 'products',
      column: 'unit_price',
      displayName: '标准单价',
      description: '产品目录标准单价（NUMERIC(18,2)）。',
      aliases: ['定价'],
      semanticRole: 'measure',
      unit: 'currency',
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'orders',
      column: 'id',
      displayName: '订单ID',
      description: '订单主键标识。',
      aliases: ['order_id'],
      semanticRole: 'identifier',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'orders',
      column: 'order_no',
      displayName: '订单号',
      description: '订单唯一业务编号。',
      aliases: ['订单编号'],
      semanticRole: 'identifier',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'orders',
      column: 'customer_id',
      displayName: '下单客户ID',
      description: '外键关联 customers.id。',
      aliases: ['客户ID'],
      semanticRole: 'identifier',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'orders',
      column: 'order_date',
      displayName: '订单日期',
      description: '订单创建业务日期，常用作按月/按日统计维度。',
      aliases: ['下单日期', '成交日期'],
      semanticRole: 'time',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'orders',
      column: 'status',
      displayName: '订单状态',
      description: '订单当前履行状态；计算有效订单与有效销售额时仅计入 completed。',
      aliases: ['状态'],
      semanticRole: 'status',
      unit: null,
      enumValues: [
        { value: 'completed', label: '已完成', description: '有效订单，计入销售额统计' },
        { value: 'cancelled', label: '已取消', description: '无效订单，默认排除在销售额之外' },
      ],
    },
    {
      database,
      schema,
      table: 'orders',
      column: 'subtotal_amount',
      displayName: '订单小计金额',
      description: '折扣前订单商品行汇总金额（NUMERIC(20,4)）。',
      aliases: ['小计'],
      semanticRole: 'measure',
      unit: 'currency',
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'orders',
      column: 'discount_amount',
      displayName: '订单折扣金额',
      description: '订单级优惠抵扣金额（NUMERIC(20,4)）。',
      aliases: ['优惠金额', '折扣'],
      semanticRole: 'measure',
      unit: 'currency',
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'orders',
      column: 'total_amount',
      displayName: '订单实付总金额',
      description: '扣除折扣后的订单总金额（NUMERIC(20,4)），与 orders.currency 对应。',
      aliases: ['成交金额', '订单金额'],
      semanticRole: 'measure',
      unit: 'currency',
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'orders',
      column: 'currency',
      displayName: '币种',
      description: '订单金额计价币种；包含 CNY 与 USD，汇总金额时必须按币种分列统计，严禁跨币种直接混加。',
      aliases: ['货币'],
      semanticRole: 'currency',
      unit: null,
      enumValues: [
        { value: 'CNY', label: '人民币' },
        { value: 'USD', label: '美元' },
      ],
    },
    {
      database,
      schema,
      table: 'order_items',
      column: 'order_id',
      displayName: '所属订单ID',
      description: '外键关联 orders.id。',
      aliases: ['订单ID'],
      semanticRole: 'identifier',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'order_items',
      column: 'product_id',
      displayName: '产品ID',
      description: '外键关联 products.id。',
      aliases: ['商品ID'],
      semanticRole: 'identifier',
      unit: null,
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'order_items',
      column: 'quantity',
      displayName: '购买数量',
      description: '该订单行购买的产品数量。',
      aliases: ['件数', '数量'],
      semanticRole: 'measure',
      unit: '件',
      enumValues: [],
    },
    {
      database,
      schema,
      table: 'order_items',
      column: 'line_amount',
      displayName: '行金额',
      description: '该订单行小计金额（NUMERIC(20,4)），继承所属订单的币种。',
      aliases: ['明细金额'],
      semanticRole: 'measure',
      unit: 'currency',
      enumValues: [],
    },
  ];

  const relations: DemoSemanticRelationSeed[] = [
    {
      source: ref('orders', 'customer_id'),
      target: ref('customers', 'id'),
      joinType: 'inner',
      cardinality: 'many_to_one',
      description: '每笔订单归属于一个客户（多对一）。按客户维度拆分销售额时经此关联。',
    },
    {
      source: ref('order_items', 'order_id'),
      target: ref('orders', 'id'),
      joinType: 'inner',
      cardinality: 'many_to_one',
      description: '每条订单明细归属于一笔订单（多对一）。直接关联 orders.total_amount 汇总时须先聚合避免重复计数。',
    },
    {
      source: ref('order_items', 'product_id'),
      target: ref('products', 'id'),
      joinType: 'inner',
      cardinality: 'many_to_one',
      description: '每条订单明细对应一个产品（多对一）。按产品或品类分析时经此关联。',
    },
  ];

  const terms: DemoSemanticTermSeed[] = [
    {
      kind: 'term',
      code: 'valid_order',
      name: '有效订单',
      aliases: ['成交订单', '已完成订单'],
      definition: '仅包含已完成状态（status = \'completed\'）的订单，自动排除已取消（status = \'cancelled\'）订单。',
      filterSql: "orders.status = 'completed'",
      aggregationSql: null,
      referencedColumns: [ref('orders', 'status')],
      unit: null,
      currencyNote: null,
    },
    {
      kind: 'metric',
      code: 'valid_sales_amount',
      name: '有效销售额',
      aliases: ['有效成交额', '净销售额', '已完成订单金额'],
      definition: '有效订单（orders.status = \'completed\'）的实付总金额之和，按 orders.currency（CNY / USD）分别汇总，禁止跨币种混加。',
      filterSql: "orders.status = 'completed'",
      aggregationSql: 'SUM(orders.total_amount)',
      referencedColumns: [
        ref('orders', 'status'),
        ref('orders', 'total_amount'),
        ref('orders', 'currency'),
      ],
      unit: 'currency',
      currencyNote: '订单含 CNY（人民币）与 USD（美元）两种计价币种，必须按 orders.currency 分列汇总，严禁跨币种直接相加。',
    },
    {
      kind: 'metric',
      code: 'valid_order_count',
      name: '有效订单数',
      aliases: ['成交订单量', '有效单量'],
      definition: '有效订单（orders.status = \'completed\'）的去重订单笔数。',
      filterSql: "orders.status = 'completed'",
      aggregationSql: 'COUNT(DISTINCT orders.id)',
      referencedColumns: [ref('orders', 'id'), ref('orders', 'status')],
      unit: '单',
      currencyNote: null,
    },
  ];

  return { tables, columns, relations, terms };
}
