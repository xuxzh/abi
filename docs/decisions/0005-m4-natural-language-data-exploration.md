# ADR 0005　M4 自然语言数据探索、业务语义与三档外发策略

**已采纳 · 2026-12-31 · M4 Q1–Q17**

[词汇表](../../GLOSSARY.md) · [产品](../product.md) · [架构](../architecture.md) · [路线图](../roadmap.md) · [迁移清单](../migration.md) · [ADR 0001](./0001-product-and-architecture.md) · [ADR 0002](./0002-m1-identity-authz-and-audit.md) · [ADR 0003](./0003-m2-connections-and-controlled-query.md) · [ADR 0004](./0004-m3-pi-tools-and-conversations.md)

本记录细化 ADR 0001 Q3、Q8–Q11、Q19–Q20、Q24–Q26、Q39、Q41、Q46–Q48 与 Q66–Q68，承接 ADR 0002 的身份与审计约束、ADR 0003 的列级 **Approved Scope** 与三层只读 **Controlled Query**，以及 ADR 0004 的单一 Pi Agent 循环、**Task** 状态机、**Receipt** 幂等与双协议出站模型。

当前基线为 `main`（`209369d`，M0–M3 已合入，平台迁移至 `0018`）。迁移参考范围对应 [migration.md](../migration.md) 中的 A14、A17、A18、A21、A24、A29、W15–W17、S06–S09、S11 与 X06；参考仓 `report-platform` B1（`7a490a34caf6b44fd19a038b223b702918ea1db4`）仅作只读行为核对，不照搬已舍弃实现。下文 Q1–Q17 为 M4 设计对齐编号；已采纳决定确立实施目标，不代表代码已交付或通过验收。

## 1. 统一工作台的数据探索入口与 M4 边界（Q1）

M4 在既有统一对话工作台（`/workspace`、`/workspace/:conversationId`）内平滑开启自然语言数据探索，同时严守 M3「普通问答默认不读业务数据」的约束：

- **显式数据源范围选择**：对话每轮支持三种 `dataSourceScope` 模式：
  - `none`（默认）：纯普通问答模式，服务端完全不向 Pi 暴露任何业务数据工具，不读取业务目录或历史业务结果；
  - `single`（指定单个 `dataSourceId`）：锁定单数据源探索，直接加载目录/语义、只读查询、澄清与呈现工具；
  - `authorized_all`（全部已授权数据源）：额外暴露 `list_data_sources` 由模型按需发现候选源，但 M4 **单次只读查询仍限定单个数据源**，不做异构跨源合并。
- **跨轮沿用与实时复验**：同一 **Conversation** 默认沿用上一轮的数据源范围选择；每轮受理及每次工具调用前均在服务端实时复验数据源状态与当前 **User** 的 `data_source.use` ∩ `Resource Grant(data_source, id, 'use')`。`dataSourceScope` 纳入 `SubmitTaskRequest` 与请求指纹。
- **M4 硬边界**：明确**不提前实现** M5（生成 React/TSX 页面源码、编译、独立沙箱执行、修订与发布）、M6（Excel/CSV 文件供数、多源结果有界合并、个人数据库连接创建、SQL 历史与收藏全量、`.xlsx` 与图表 PNG 导出）及 M8（MCP Server、公共/个人技能管理、跨会话长期记忆、用量分析仪表盘）。

**Considered Options**
- 在无显式选择时对所有 `chat.use` 用户默认挂载业务探索工具：容易导致普通非业务问答触发多余目录读取，破坏 M3「普通问答默认不读业务数据」的验收边界，否决。

**Consequences**
- 普通问答与数据探索共享统一工作台与任务链路，职责清晰且无隐式越权查库风险；M5/M6 可在同一工作台外壳与数据源范围契约上自然扩展。

## 2. 平台 PG 18 表结构、迁移编号与最小权限设计（Q10）

所有 M4 平台持久化结构均落入内置 PostgreSQL 18，严格遵守 `abi_app` 最小权限基线（`NOSUPERUSER NOCREATEDB NOCREATEROLE`，禁止超管扩展与 `pgcrypto`，统一使用内置 `gen_random_uuid()`、显式 `CHECK` 约束、外键级联与版本化单事务 SQL 迁移）。迁移编号从 `0019` 顺序递增：

| 迁移文件 | 变更对象 | 核心字段与职责 |
| --- | --- | --- |
| `0019_m4_egress_and_export_permission.sql` | 扩展 `abi_data_source`、`abi_data_source_approved_column`、`abi_role_permission` | `abi_data_source` 增 `egress_policy VARCHAR(32) NOT NULL DEFAULT 'controlled_aggregate'`（`metadata_only` / `controlled_aggregate` / `controlled_detail`）与 `allow_export BOOLEAN NOT NULL DEFAULT true`；`abi_data_source_approved_column` 增 `egress_mode VARCHAR(24) NOT NULL DEFAULT 'inherit'`（`inherit` / `masked` / `block_egress`）与 `masking_rule VARCHAR(32) NULL`（`partial_mask` / `hash` / `redact`）；为内置 `admin` 角色补齐 `export.use`（`creator`/`viewer` 默认不授予） |
| `0020_m4_semantic_catalog.sql` | 新建 `abi_semantic_table`、`abi_semantic_column`、`abi_semantic_relation`、`abi_semantic_term` | 全部通过 `data_source_id REFERENCES abi_data_source(id) ON DELETE CASCADE` 挂靠单源，统一含 `status ('draft' \| 'confirmed')`、`source_origin ('manual' \| 'ai_suggested' \| 'demo_seed')`、`confirmed_by`、`confirmed_at`；分别承载表说明/别名、列说明/别名/语义角色/单位/枚举 JSONB、表间关联（来源列、目标列、连接类型、基数）、业务术语与指标口径（`kind ('term' \| 'metric')`、`code`、业务定义、SQL 聚合/过滤片段、`referenced_columns` JSONB、单位/币种口径说明） |
| `0021_m4_exploration_runtime.sql` | 扩展 `abi_agent_conversation`；新建 `abi_exploration_query_result`、`abi_exploration_presentation`、`abi_exploration_clarification` | `abi_agent_conversation` 增 `active_data_source_mode`（默认 `'none'`）、`active_data_source_id`（`ON DELETE SET NULL`）与 `confirmed_context JSONB`（仅存已确认口径/偏好，严禁存原始业务行）；`abi_exploration_query_result` 保存有界受控查询结果、`sql_text`、`sql_fingerprint`、`param_names`、`referenced_columns`、`columns`、`rows`、`row_count`、`truncated`、`duration_ms`、`egress_policy_applied`、`egress_decision`、`expires_at`；`abi_exploration_presentation` 保存校验通过的 S11 呈现块与披露元数据；`abi_exploration_clarification` 保存澄清问题、选项、自由输入标记、状态（`open` / `answered` / `superseded` / `dismissed`）及应答关联 |
| `0022_m4_exploration_settings.sql` | 写入 `abi_system_setting` 默认键 | 配置探索结果保留期、导出行数/体积/频率限额、模型外发行数/字节上限，并调整 M4 单任务默认模型调用/工具调用预算 |
| `0023_m4_semantic_suggestion_usage_purpose.sql` | 扩展 `abi_model_usage`（`usage_purpose`） | 区分语义建议草稿生成的模型调用用途与普通对话调用，便于审计与用量核算 |
| `0024_m4_result_masked_columns.sql` | 扩展 `abi_exploration_query_result` | 新增可空 `egress_modes_applied JSONB`（记录执行时各引用列的生效外发模式与脱敏规则快照），供多轮历史复验识别 `inherit -> masked` 收紧与脱敏规则变更（旧行缺失快照时按 fail-closed 脱敏） |

具体实施拆分子任务时，按 `0019`–`0024` 编号区间严格顺序落地，保持单向演进、幂等且与 `abi_instance_meta.schema_baseline` 对齐。

## 3. 三档外发策略（Egress Policy）与双视图执行链路（Q2、Q3、Q11）

严格区分「**用户能查什么**（`data_source.use` ∩ `Resource Grant(use)` ∩ **Approved Scope**）」与「**模型能收到什么**（**Egress Policy** ∩ 列级单向收紧 ∩ 敏感信息脱敏 ∩ 载荷上限）」。

### 存储粒度与单向收紧规则（Q2）

- **数据源级主策略**：每个 **Data Source** 持久化 `egress_policy`，默认为 **`controlled_aggregate`**（允许受控聚合），可选 `metadata_only`（仅元数据）或 `controlled_detail`（允许受控明细）。
- **列级单向收紧覆盖**：挂接在 `abi_data_source_approved_column` 上的 `egress_mode` 默认 `inherit`，可收紧为 `masked` 或 `block_egress`。命中 [sensitive-column-rules.ts](../../packages/shared/src/sensitive-column-rules.ts) 的列即便被管理员显式加入 **Approved Scope**，默认落为 `block_egress`。**列级设置只能比源级更严格、永远不能放宽源级上限**（例如 `metadata_only` 源下所有列值均禁止外发）。

### 双视图执行链路：用户可见但模型不可见（Q3、Q11）

模型调用 `run_readonly_query` 后，服务端经 `ControlledQueryService` 执行受控只读查询并将有界结果持久化为 `abi_exploration_query_result`（生成 `resultId`）。前端按当前用户实时权限展示完整受限结果、图表、指标卡与可展开 SQL；而返回给 Pi 模型循环的 `ToolResult` 必须经过统一的 **Egress Gate**：

| 源级策略 | 用户侧可见 | 发回模型的 ToolResult（Model View） |
| --- | --- | --- |
| `metadata_only` | 按权渲染完整受限结果（表格/指标卡/图表/SQL） | **仅元数据信封**：`resultId`、列名与逻辑类型、`rowCount`、`truncated`、`durationMs`、`egressPolicy: 'metadata_only'`；**零单元格值、零聚合数值、零含业务数据的报错文本**。模型仅可基于列名与 `resultId` 绑定呈现组件与文字说明，不得捏造数字 |
| `controlled_aggregate`（默认） | 按权渲染完整受限结果 | 须通过**顶层聚合静态校验**（复用 `SqlScopeGate` 分词与结构分析：顶层含 `GROUP BY`，或全部 `SELECT` 输出为 `COUNT`/`SUM`/`AVG`/`MIN`/`MAX` 等聚合表达式与常量，且 `SELECT` 投影、`GROUP BY` 与 `MIN`/`MAX` 均不含 `block_egress` 列）。校验通过后按列级脱敏与载荷上限回传聚合结果；若查询为明细查询，结果仍可落盘供用户查看，但回给模型的载荷自动降级为仅元数据（零行值）并提示模型如需数值分析请改写为聚合查询 |
| `controlled_detail` | 按权渲染完整受限结果 | 按载荷上限回传受控明细；`block_egress` 列整列剔除/置 `[BLOCKED_BY_EGRESS_POLICY]`，`masked` 列按规则脱敏 |

### 脱敏、错误去值、载荷上限与披露审计（Q11）

- **列级脱敏规则**：
  - `partial_mask`（默认）：仅保留极少首尾字符，短字符串全部替换为 `***`；
  - `hash`：使用当前任务随机盐计算截断 SHA-256 伪匿名标识（如 `anon_8f3a2c1b`），在单次任务内保持相同值分组一致性且不泄露原值；
  - `redact`：统一替换为 `[REDACTED]`。
- **出站兜底与错误去值**：所有发往模型的工具文本均经过既有 `redactSensitiveText` 兜底；业务库原生执行异常（如 PostgreSQL `DETAIL: Key (email)=(...)`）**严禁携带业务数据值回传给模型**，仅回传脱敏错误码与通用语法/列名提示。
- **模型载荷硬上限**：单次工具结果发往模型默认上限为 **50 行**、**16 KiB UTF-8 JSON**、单字符串单元格 **256 字符**（写入 `abi_system_setting` 可在安全上界内调整）。超出仅截断模型视图并标记 `modelViewTruncated: true`，不破坏用户侧展示。
- **披露审计**：每次外发判定写入 `abi_operation_audit_log`（`action = 'agent.data_egress'`），记录 `dataSourceId`、`taskId`、`modelId`、`providerId`、`egressPolicy`、`egressDecision`（`metadata_only` / `aggregate_allowed` / `detail_allowed` / `downgraded_to_user_only` / `blocked`）、`rowsSentToModel`、`bytesSentToModel`、`maskedColumns`、`blockedColumns`、`sqlFingerprint`，**严禁写入任何单元格值或明文凭据**。

**Considered Options**
- 仅在数据源级设置三档、不做列级 `masked`/`block_egress` 覆盖：无法处理「管理员允许分析师查看某敏感业务列，但要求模型只能看脱敏值或禁看」的现实需求，否决。
- 在 `controlled_aggregate` 模式下对明细查询直接报硬错并拒绝给用户看结果：会导致「用户有明细查权、模型只有聚合外发权」的场景无法完成，改为用户侧可查看、模型侧降级零数值并提示改写聚合，兼顾安全与可用性。

## 4. 受控只读探索工具、`ControlledQueryService` 复用与 X06 技能（Q4、Q12）

以真实授权范围替换 M3 空生产 `ToolRegistry`，彻底消除对参考仓旧迁移名与空范围登记表（`explore-reviewed-scope-registry.ts` / `explore-readiness-evidence.ts`）的依赖。

### 复用 M2 `ControlledQueryService` 与 `SqlScopeGate`（Q4）

放弃参考仓 B1 的单表结构化 JSON 查询编译器（不支持多表 `JOIN`、CTE 与 `CASE WHEN`），直接复用 ABI M2 的 [ControlledQueryService](../../apps/api/src/data/controlled-query.service.ts) 与 [SqlScopeGate](../../apps/api/src/data/sql-scope-gate.ts)：

- 将 `ControlledQueryService.executeQuery` 扩展为显式区分调用渠道 `channel: 'sql_workbench' | 'agent_explore'`：
  - `sql_workbench` 保持要求 `sql_workbench.use` ∩ `data_source.use` ∩ `Resource Grant(use)`；
  - `agent_explore` 要求 `chat.use` ∩ `data_source.use` ∩ `Resource Grant(use)`（不要求 `sql_workbench.use`，使无 SQL 工作台权限的创作者仍可进行自然语言探索）。
- 两条渠道共用同一套三层只读防线、列级 Fail-Closed 白名单（禁 `SELECT *`、禁漂移列、禁未批准列）、命名参数编译、驱动并发槽与脱敏查询审计。

### 探索工具 5 件套契约（Q12）

所有工具均经 `createGuardedAgentTools` 在执行前实时复验取消状态、用户权限、数据源授权、Zod 参数校验与原子预扣预算；工具事件仅持久化脱敏执行元数据，不落盘原始业务数据。

| 工具名 | 暴露条件 | 参数 Zod Schema 摘要 | 返回形状（Model View） | 并发与时限 |
| --- | --- | --- | --- | --- |
| `list_data_sources` | `dataSourceScope.mode = 'authorized_all'` 且具备 `data_source.use` | `{ search?: string, limit?: number (1..50) }` | 当前用户有权 `use` 且活跃的数据源清单（`id`、`name`、`dialect`、`egressPolicy`、`confirmedSemanticCount`、`hasDriftWarning`） | 串行或有界并发，快速元数据读 |
| `inspect_catalog_semantics` | `single` 或 `authorized_all` 模式 | `{ dataSourceId: uuid, tables?: string[] (<=20), keyword?: string, includeRelations?: boolean, includeMetrics?: boolean }` | 仅返回 **Approved Scope** 内表列（逻辑类型、`egressMode`）、已确认（`confirmed`）表列语义、枚举、关联与指标口径，及受漂移影响的失效口径告警列表；**零未批准列、零 `draft` 语义** | 有界并发（≤2） |
| `run_readonly_query` | `single` 或 `authorized_all` 模式 | `{ dataSourceId: uuid, sql: string, params?: Record<string, scalar>, purpose: string, intent: 'aggregate' \| 'detail', maxRows?: number (1..2000) }` | `resultId`、`columns`、`rowCount`、`truncated`、`durationMs`、`egressPolicy`、`egressDecision`、`modelViewTruncated` 及经 Egress Gate 裁剪/脱敏后的 `rows`（`metadata_only` 或降级时不含 `rows`） | 有界并发（≤2），复用 `ControlledQueryConcurrencyService`；默认超时 **15s**（上限 30s），用户侧默认 **500 行**（上限 2,000 行） |
| `request_clarification` | `single` 或 `authorized_all` 模式 | `{ question: string (1..500), ambiguityTags: string[] (1..8), options?: Array<{ id, label, description? }> (<=8), allowFreeText?: boolean, contextSummary?: string }` | `{ clarificationId, status: 'open' }`，并立即优雅结束当前 Pi 循环，禁止在歧义未解前继续查库 | 串行 |
| `present_analysis` | `single` 或 `authorized_all` 模式 | `{ title: string, periodLabel?: string, caveats?: string[], disclosures: { dataSourceIds, appliedMetricCodes?, notes? }, blocks: AnalysisBlock[] }`（每块绑定已执行 `resultId` 与显式列名） | `{ presentationId, blockCount, validatedResultIds }`；校验全部 `resultId` 归属当前任务且仍有效、字段存在且图种在 S11 白名单内 | 串行 |

### 执行预算调整与 X06 内置技能（Q12）

- 鉴于典型探索任务需经历「查目录/语义 → 查数 →（可能自纠一次 SQL）→ 声明呈现 → 总结」，将 `abi_system_setting` 默认值调整为 `agent.maxModelCallsPerTask = 10`（M3 原为 6）、`agent.maxToolCallsPerTask = 15`（M3 原为 10）；保留 180 秒总任务时限、每步重试计入预算及管理员配置上界。
- 在 [skills/manifest.json](../../skills/manifest.json) 增补 X06 中的三项只读分析内置技能（均随包交付并做 SHA-256 摘要校验，`page-development` 留至 M5）：
  - `data-discovery`（业务事件识别、主表/明细与重复计数核对、歧义澄清）；
  - `sql-development`（显式列名、方言语法、半开时间区间、命名参数与先聚合再关联）；
  - `trend-analysis`（时间口径、同比环比基期、缺口不插值、方向/幅度/拐点/异常表述）。
  技能严格只提供分析方法指导，不扩大任何权限或外发范围。

## 5. 业务语义目录、AI 建议确认与漂移联动（Q5、Q9、Q13）

- **归属与权限（Q5）**：表/列说明、字段别名、枚举值、表间关联关系、业务术语与指标口径全部挂靠单个 **Data Source**。维护、编辑、生成和确认 AI 语义建议复用 `data_source.manage` ∩ `Resource Grant(data_source, id, 'manage')`；探索与目录读取已确认语义复用 `data_source.use` ∩ `Resource Grant(data_source, id, 'use')`。M4 不新增独立 `semantic.manage` 功能码。
- **指标口径定位（Q5）**：指标口径作为面向人与 Agent 的结构化口径契约（名称、别名、业务定义、依赖的表列引用 `referenced_columns`、标准过滤/聚合 SQL 片段及单位/币种说明），供 Agent 生成 SQL 时遵循并在结果披露区明示；对齐 [product.md](../product.md) 首版取舍，不建设独立指标编译引擎或建模语言。
- **AI 建议确认流与出站边界（Q5、Q13）**：
  - 所有语义表带 `status ∈ {'draft', 'confirmed'}`。探索工具与提示词**严格只读取 `confirmed` 条目**，`draft` 绝不静默生效；
  - 数据源管理页提供「AI 生成语义建议」触发入口（校验 `data_source.manage` ∩ `Resource Grant(manage)` ∩ 所选模型 `use` 授权，不要求 `data_source.use`）。生成请求**仅发送当前 Approved Scope 的表名、列名、逻辑类型与已有 `confirmed` 语义，严禁发送任何业务数据样本行或未批准表列**；调用计入 `abi_model_usage`（`purpose = 'semantic_suggestion'`）并受频控；
  - AI 建议仅以 `status = 'draft'`、`source_origin = 'ai_suggested'` 写入，不会覆盖已有 `confirmed` 条目；经管理员审核编辑并显式确认后才转为 `confirmed`，同时写入 `abi_operation_audit_log`。
- **与 Schema Snapshot 漂移的实时联动（Q13）**：
  - 当业务库删表、删列、改名并重新同步 **Schema Snapshot**，或管理员将某列移出 **Approved Scope** 时，系统**不自动删除也不自动重命名**既有语义、关联与指标口径；
  - 实时比对依赖引用，计算 `semanticDriftStatus ∈ {'healthy', 'unapproved_ref', 'drifted_ref'}`：管理面标红提示修复；探索工具 `inspect_catalog_semantics` 自动排除失效关联与指标口径并在响应中显式列出受漂移影响的口径清单；运行期若发生撤权或漂移，`run_readonly_query` 在执行前实时阻断并记入拒绝审计。
- **Demo Source 示例语义预置（Q9）**：启用或重建 **Demo Source**（`abi_demo`）时，同步预置一组 `confirmed`（`source_origin = 'demo_seed'`）的示例语义，包括 4 张表说明与外键关联（`orders.customer_id -> customers.id` 等）、`orders.status` 枚举（`completed` / `cancelled`）、术语「有效订单（`orders.status = 'completed'`）」及指标「有效销售额（`SUM(orders.total_amount)`，并明示 `orders.currency` 含 `CNY`/`USD` 须按币种分列统计，禁止跨币种混加）」，同时保持 `customers.{phone,email,address}` 排除在默认 **Approved Scope** 之外。

## 6. 澄清交互契约、SSE 事件与多轮上下文（Q6、Q14）

- **任务状态机零扩张（Q6）**：沿用 M3 的 7 个 `TaskStatus`，不引入非终态挂起状态。模型调用 `request_clarification` 后，当前 **Task** 正常进入终态 `status = 'succeeded'`、`reasonCode = 'clarification_required'`，持久化结构化 **Clarification** 卡片并推送事件。优点是不占用每用户 2 个活跃任务并发槽与 180 秒总超时，API 重启不会把等待人工回复的任务误标为 `interrupted`，且用户可随时点选选项、自由回复、忽略改问或切换模型。
- **SSE 事件扩展（Q14）**：沿用 `v = 1` 信封与任务内严格递增 `seq`，新增 3 类持久化脱敏任务事件（**严禁包含业务明细值**）：
  - `exploration.query_executed`（`resultId`、`dataSourceId`、`rowCount`、`truncated`、`durationMs`、`egressPolicy`、`egressDecision`、`sqlFingerprint`）；
  - `exploration.presentation_ready`（`presentationId`、`title`、块类型摘要）；
  - `exploration.clarification_requested`（`clarificationId`、`question`、`ambiguityTags`、`options`、`allowFreeText`）。
- **请求指纹与收据幂等（Q14）**：`SubmitTaskRequest` 新增可选 `dataSourceScope` 与 `clarificationResponse: { clarificationId, selectedOptionIds?, freeText? }`；将两者纳入请求指纹并升级 `TASK_REQUEST_FINGERPRINT_VERSION = 2`（保留历史 `v = 1` 任务读取兼容），无缝复用 M3 **Receipt** 查询与 `abi_agent_request_seal` 原子封闭。
- **多轮上下文继承、实时复验与跨供应商切换（Q14）**：
  - 用户回答澄清或确认口径后，新 **Task** 受理时将确认结果写入 `abi_agent_conversation.confirmed_context`（如有效订单过滤条件、币种分组偏好），前端顶部可查看或手动清除；后续追问自动沿用；
  - 每次拼装 **Model Context** 时，对历史轮次关联的探索结果**逐条实时复验**当前用户的 `data_source.use` 资格、数据源活跃状态与最新 `egress_policy`：若某历史数据源已撤权、停用或外发策略收紧（如由 `controlled_detail` 改为 `metadata_only`），服务端自动剔除该历史轮发往模型的数值片段并替换为策略变更占位提示，防止通过历史上下文绕过撤权或外发收紧；
  - 跨供应商切换继续遵守 M3 确认弹窗；用户选 `current_turn_only` 时随 `context_start_task_id` 同步清空 `confirmed_context`；选 `include_history` 同样不得越过实时权限与最新 **Egress Policy**。

**Considered Options**
- 新增非终态 `awaiting_clarification` 暂停并恢复同一 **Task**：需改造活跃任务部分唯一索引、并发槽占用、总超时、重启恢复与多端取消竞争，且与用户改问新问题或跨供应商切换冲突，复杂度收益比低，否决。

## 7. 结构化分析结果（S11）、安全渲染、结果持久化与 M5 衔接（Q8、Q15）

- **S11 声明式共享契约（Q8）**：在 `packages/shared` 建立独立于旧报表设计器的声明式 `AnalysisPresentation` Zod 4 契约，支持三类受控呈现块，所有块**必须绑定服务端已执行的 `resultId` 与显式列名**（防止模型凭空编造数值，且支持 `metadata_only` 模式直接渲染图表与指标卡）：
  - `kpi_cards`：指标标题、绑定字段、精确数值/单位格式化与可选对比注释；
  - `table`：显式列定义、逻辑类型格式（保留高精度 `DECIMAL` 十进制字符串）、排序与截断提示；
  - `chart`：仅允许白名单声明式图种（`line`、`bar`、`area`、`pie`、`scatter`）与维度/系列/度量字段映射。
- **披露与安全渲染边界（Q8）**：
  - 每个结构化结果附带统计期间（`periodLabel`）、数据来源名称、已应用口径列表、可展开 SQL（按权显示，含截断与错误提示）以及「结果仅说明相关性/仍需查证」的 `caveats` 提示；
  - 前端引入 `echarts`，在主站内通过受控适配器将 S11 声明式契约映射为 ECharts option，**严禁接受模型输出的原始 ECharts option 对象、自定义 JS formatter、原始 HTML 或任意 TSX 执行**；
  - 简单结果在对话流内嵌摘要卡片，支持一键展开右侧可调宽度分析工作区（与 M5 页面工作区复用同一外壳）。持久化后的 `AnalysisPresentation` 与 `abi_exploration_query_result` 查询定义直接构成 M5「从探索结果创建交互页面」的干净输入契约。
- **结果持久化、历史重读复验与保留期（Q15）**：
  - 单条 `abi_exploration_query_result` 仅保存受控有界结果（默认 500 行、硬上限 **2,000 行**，序列化体积硬上限 **2 MiB**，超出即截断并标记 `truncated = true`）；
  - 历史对话刷新或重新读取结果数据时，服务端实时复验归属权、`chat.use` ∩ `data_source.use` ∩ `Resource Grant(use)`、数据源活跃状态与涉及列仍在 **Approved Scope** 内；不满足时拒绝下发原业务行并返回脱敏占位提示；
  - `abi_exploration_query_result` 默认保留 **7 天**（`abi_system_setting` 可设 1–90 天），接入既有 `DataRetentionService` 定时分批清理（到期仅清除行快照，保留对话文本与脱敏执行元信息）；主动删除对话时级联立即清除全部结果、呈现与澄清记录。

## 8. M4 轻量导出范围、权限、限额、公式注入防护与审计（Q7、Q16）

- **格式边界（M4 vs M6，Q7）**：M4 交付同步直出的 **CSV**（表格数据）与 **Markdown**（分析结论、统计期间、数据源、已确认口径、指标/表格摘要与可展开脱敏 SQL）；**Excel（`.xlsx`，引入 `exceljs`）与图表 PNG 导出**明确留待 M6 补齐，贴合 [roadmap.md](../roadmap.md) 的阶段边界。
- **独立功能权限与全链路实时复验（Q7、Q16）**：
  - 新增规范 **Function Permission** `export.use`；遵循 [product.md](../product.md)「导出需另行判定」，内置 `creator` 与 `viewer` 角色默认**不授予** `export.use`（`admin` 维持现有全量内置权限惯例），同时数据源级支持 `allow_export`（默认 `true`）独立开关；
  - 提供同步接口 `POST /api/v1/exploration/exports`（无传统后台任务表与下载票据，核验通过直接流式返回 `Content-Disposition: attachment`）；
  - 每次导出均实时核验：`export.use` ∩ `data_source.use` ∩ `Resource Grant(data_source, id, 'use')` ∩ 数据源 `active` ∩ `allow_export = true` ∩ 结果归属本人 ∩ 结果涉及全部列仍在 **Approved Scope** 且无漂移。CSV 基于指定 `resultId` 已落盘结果生成（所见即所得，不二次重查业务库；若原查询已截断则在响应头与界面明示截断范围）。
- **硬限额、持久化频控与公式注入防护（Q16）**：
  - 行数上限默认 **5,000 行**（上界 10,000）、单次体积上限 **10 MiB**，超限返回 `400 EXPORT_LIMIT_EXCEEDED` 提示缩小范围；
  - 频率限制默认 **每用户每自然分钟 5 次**，复用 M3 的 PG 持久化表 `abi_agent_rate_bucket`（`scope = 'exploration_export'`），进程重启不重置，超限返回 `429 RATE_LIMITED` 与 `Retry-After`；
  - **电子表格公式注入防护**：对 CSV 所有非纯数字字符串单元格，凡去除前导空白后以 `=`, `+`, `-`, `@`, `\t`, `\r` 开头者一律前缀单引号 `'` 并按 RFC 4180 转义；同时精确放行纯负数（如 `-123.45`）并保持高精度 `DECIMAL` 数值列原样，不破坏数值计算性。
- **审计字段（Q16）**：每次导出（含成功、越权拒绝、超限与频控拒绝）写入 `abi_operation_audit_log`（`action = 'exploration.export'`），记录 `format`、`dataSourceId`、`taskId`、`resultId`/`presentationId`、`rowCount`、`byteSize`、`truncated`、`formulaGuardAppliedCount`、`outcome`、`reason`，严禁包含业务单元格内容。

## 9. 验收标准答案对账与 CI 分层验证策略（Q9、Q17）

所有常规与 CI 验证在隔离环境中完成，严禁使用外部生产模型密钥或真实客户数据；真实外部模型与达梦真库状态单独如实标注。

| 验证层 | 入口 | 必查行为与对账证据 |
| --- | --- | --- |
| 纯单测与组件边界 | `pnpm check` | S06/S08/S11 契约、Egress Gate 三档裁剪与列级脱敏、顶层聚合形状校验、语义漂移状态计算、CSV 公式注入防护（含前导空白与负数保真）、前端 ECharts 白名单安全适配器与澄清/工作区边界测试 |
| 隔离 PG 18 + `abi_demo` 集成测试 | `pnpm test:integration:docker` | `0019`–`0024` 迁移幂等与最小权限；语义 CRUD 与 AI 草稿确认（验证零业务行外发）；`ControlledQueryService` `agent_explore` 渠道隔离；三档外发载荷检查；**执行中撤权**（运行期撤 `data_source` `use` 立即阻断并隐藏历史结果）；**越界查询**（查 `customers.phone` / `SELECT *`）；**结构漂移**（对 `abi_demo` 执行 `ALTER TABLE ADD/DROP COLUMN` 并同步快照后阻断过期列并标出失效口径）；**结果截断提示**；**导出越权**（无 `export.use` / 已撤权 / `allow_export = false`）、超限、重启后频控持续生效与公式注入防护 |
| 确定性 AI 评估与标准答案对账 | `pnpm test:ai` | 扩展本地双协议（OpenAI Chat Completions & Anthropic Messages）脚本化 Mock 模型 + **Outbound Payload Inspector**（逐字节检查全部发往 Mock 模型的 HTTP 请求体），配合基于 `buildDemoDataset()` 用 `BigInt` 独立计算的精确十进制标准答案：对账「每月有效销售额（排除 `cancelled`，按月与 `CNY`/`USD` 分列）」与「多轮追问按客户拆分」；断言 `metadata_only` 模式下用户看到精确结果但模型实收 HTTP body 零业务数值 |
| 全栈 Playwright E2E | `pnpm test:e2e:m4:docker`（接入 CI） | 隔离非超管 PG 18 + `abi_demo` + 构建产物 API/Web + 本地双协议 Mock 模型：真实浏览器走通 Demo Source 启用与示例语义、每月有效销售额渲染（指标卡/表格/ECharts 图表/SQL 与来源口径披露）、按客户拆分多轮追问、歧义澄清与点选恢复、三档外发切换与载荷核对、执行中撤权/越界/漂移/截断反馈、无权与有权导出及 `/settings/audit` 脱敏核验（保留 M1–M3 回归） |
| 获授权真实模型（可选独立入口） | `pnpm test:ai:real` | 显式授权运行，CI 默认不执行；缺授权端点时在 `docs/migration.md` 如实标为「未验证（缺授权端点）」 |

## 总体取舍后果

- 复用 M2 `ControlledQueryService` 与 `SqlScopeGate` 取代 B1 单表 JSON 查询编译器，大幅减少双轨维护并天然支持多表 `JOIN` 与四方言精确数值，代价是模型必须编写符合白名单的显式列名 SQL（由 `sql-development` 技能与结构化报错自纠保障）。
- 「用户结果落盘（`resultId`）+ 模型侧 Egress Gate 裁剪」双视图架构使 `metadata_only` 模式在零数据值外发的前提下仍能为用户提供完整表格、指标卡与 ECharts 图表；代价是新增有界结果快照表及 7 天保留期清理，并要求历史重读、上下文组装与导出三处统一执行实时复验。
- 澄清采用当前 **Task** 结构化终态而非挂起任务，完整保护了 M3 的单活跃任务约束、并发预算与崩溃恢复语义。
