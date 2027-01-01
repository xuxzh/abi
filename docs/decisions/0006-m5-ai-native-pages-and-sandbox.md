# ADR 0006　M5 AI 原生页面、受控查询绑定与独立来源沙箱

**已采纳 · 2027-01-01 · M5 Q1–Q13**

[词汇表](../../GLOSSARY.md) · [产品](../product.md) · [架构](../architecture.md) · [路线图](../roadmap.md) · [迁移清单](../migration.md) · [ADR 0001](./0001-product-and-architecture.md) · [ADR 0002](./0002-m1-identity-authz-and-audit.md) · [ADR 0003](./0003-m2-connections-and-controlled-query.md) · [ADR 0004](./0004-m3-pi-tools-and-conversations.md) · [ADR 0005](./0005-m4-natural-language-data-exploration.md)

本记录细化 ADR 0001 Q3、Q8、Q11–Q17、Q20、Q24、Q26、Q29、Q31–Q32、Q37–Q41、Q47–Q48 与 Q55–Q56，承接 ADR 0002 的身份与审计约束、ADR 0003 的列级 **Approved Scope** 与三层只读 **Controlled Query**、ADR 0004 的单一 Pi Agent 循环与 **Task** / **Receipt** 幂等语义，以及 ADR 0005 的 **Exploration Result**、**Egress Policy** 与列级脱敏规则。

当前基线为 `main`（`775f90f`，M0–M4 已合入，平台迁移至 `0024`）。迁移参考范围对应 [migration.md](../migration.md) 中的 A16（仅取查询编译部分）、A22、A26、A28、W17–W20（其中 W20 `@antv/s2` 经 Q11 决定在 M5 暂缓）、S07、S10–S11、X06–X09；参考仓 `report-platform` B1（`7a490a34caf6b44fd19a038b223b702918ea1db4`）仅作只读行为核对，不照搬原仓 PoC 命名与已舍弃依赖。下文 Q1–Q13 为 M5 设计对齐编号；已采纳决定确立实施目标，不代表代码已交付或通过验收。

## 1. 页面与会话生命周期解耦及创建入口（Q1）

**Page** 是独立持久化的一等平台资源，不隶属于任何单个 **Conversation** 的生命周期：

- **数据关系**：`abi_page` 记录 `owner_user_id`、`origin_conversation_id UUID NULL ON DELETE SET NULL` 与 `source_presentation_id UUID NULL ON DELETE SET NULL`；`abi_agent_conversation` 扩展 `active_page_id UUID NULL ON DELETE SET NULL`。同一会话先后可创建或切换多个页面，但同一时刻至多聚焦编辑一个活跃目标页。
- **创建与切换入口**：
  - 在 M4 `AnalysisPresentation` 卡片与右侧 [AnalysisWorkspacePanel.tsx](../../apps/web/src/features/conversations/AnalysisWorkspacePanel.tsx) 内提供「创建交互页面」入口，携带 `sourcePresentationId` 与对应探索查询定义在**同一会话**内启动建页任务；
  - 也支持在会话中直接以自然语言请求创建页面；
  - 右侧可调宽工作区复用同一外壳，在「分析结果 / 页面预览 / 源码与绑定」视图间切换。
- **删会话后独立续改**：删除原 **Conversation** 仅级联清除聊天消息、**Exploration Result** 与 **Clarification**，并将 `abi_page.origin_conversation_id` 置空，页面、工作区与全部 **Page Revision** 完整保留；用户从 `/pages` 点击「继续对话修改」时，系统**新建一个干净会话**并绑定 `active_page_id = page.id`（仅注入当前页面源码摘要、**Query Binding** 与修订状态作为上下文，**不复制页面、不恢复已删除的聊天内容**）。

**Considered Options**
- 将页面直接挂靠在 `conversation_id ON DELETE CASCADE` 下：删除原会话会连带丢失已发布或待续改的页面，违背独立资产模型，否决。
- 删除会话时自动复制页面或归档旧聊天记录供恢复：造成页面身份分裂且违背用户删除对话内容的预期，否决。

**Consequences**
- 会话清理与页面资产演进彻底解耦，M6/M7 的多页管理、协作与外部客户端编辑均可在同一 `abi_page` 主键上扩展。

## 2. 受控 Query Binding 与参数化执行（去独立数据集表）（Q2）

不建设独立数据集表或数据集发布流。每个不可变 **Page Revision** 直接内嵌强类型 **`Query Binding` 列表**：

- **绑定定义契约**：每条绑定包含 `id`（页面内唯一标识，如 `monthly_sales`）、`dataSourceId`、`sql`（含 `:paramName` 命名占位符的只读 SQL）、`params` 参数声明列表（`name`、`type: 'string' | 'number' | 'boolean' | 'date' | 'month' | 'enum'`、`required`、`defaultValue?`、可选 `allowedValues?` / `min` / `max`）、`maxRows`（默认 500、硬上限 2,000）与 `purpose`。
- **保存与编译期校验**：写入或编译绑定时，立即复用 M2 `assertReadOnlySql`、`SqlScopeGate`（对照当前 **Approved Scope**）及 `extractNamedParams(dialect, sql)`，强制要求 SQL 中提取的 `:paramName` 与声明的 `params` **精确双向匹配**（禁止未声明占位符或多余无效参数）。
- **运行期执行链路（零 SQL 下发浏览器）**：**Sandbox** 永不向服务端提交 SQL，仅发起 `{ bindingId, params }` 请求。服务端依据当前生效修订（编辑预览取草稿修订，查看已发布页取 `published_revision_id`）查找对应绑定，按参数声明严格校验类型、必填性、数值范围、枚举白名单与月份格式（`YYYY-MM`），并拒绝一切未知参数键；随后经 `ControlledQueryService` 新增渠道 **`channel: 'page_query'`** 参数化编译执行（PG `$1`、MySQL `?`、MSSQL `@p1`、DM8 `:1`），彻底杜绝参数注入与非法绑定。
- **与 M4 外发策略衔接**：Agent 在建页或改页过程中若需要读取查询样本或验证绑定结果，仍严格经过 M4 **Egress Gate**（遵守数据源 `egress_policy` 与列级脱敏）；浏览器渲染结果则经服务端页面授权与 **Page Disclosure** 裁决（见 §5）。

**Considered Options**
- 恢复独立数据集实体与发布流程：与 ADR 0001 Q17（移除独立数据集产品）及 [migration.md](../migration.md) A16 裁剪要求冲突，增加多余版本矩阵，否决。
- 允许沙箱传递参数化片段或动态拼装 WHERE 条件：打开 SQL 注入与绕过 **Approved Scope** 的攻击面，否决。

## 3. 服务端编译、AST 安全门禁与产物存储（Q3、Q11）

放弃在浏览器端用 `@babel/standalone` 或 `esbuild-wasm` 编译原始 TSX，统一在 NestJS 服务端以单一编译真源完成安全静态检查与虚拟打包：

- **依赖引入**：在 `@abi/api` 引入精确锁定版本的 `esbuild`（MIT）与 `typescript`（Apache-2.0，从根 `devDependencies` 提升为运行依赖）。全程无 shell 调用、无动态包安装、无服务端执行生成代码。
- **TS AST 安全检查与导入白名单**：
  - 仅允许导入：`react`、`react/jsx-runtime`、`@abi/page-sdk`、`@abi/page-charts`、`@abi/page-ui`、`lucide-react` 以及工作区内合法相对 POSIX 模块路径（严防 `..` 路径穿越）；
  - 明确拦截：`window`、`globalThis`、`self`、`parent`、`top`、`opener`、`frameElement`、`frames`、`document`、`fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`eval`、`new Function`、动态 `import()`、`dangerouslySetInnerHTML` 及一切未列明外部包。
- **虚拟文件系统打包与诊断**：通过 `esbuild` 虚拟插件将工作区 TSX/TS/CSS 打包为标准 ES Module 产物（`format: 'esm'`，白名单依赖标记 `external` 并由沙箱预装运行时映射），输出带阶段（`security` / `compile`）、错误码、文件路径及行列号的结构化诊断供 Agent 自主修复。
- **产物存储**：将 `source_files JSONB`、`query_bindings JSONB`、`compiled_bundle TEXT` 与 SHA-256 `bundle_sha256` 直接原子存入 PG 18 的 `abi_page_revision`（默认上限：源文件数 ≤ 20、源码总字节 ≤ `512 KiB`、产物字节 ≤ `1 MiB`）。不引入外置对象存储；由于修订不含任何业务数据行，不纳入临时结果清理，随页面长期保留直至页面被删除。

**Considered Options**
- 浏览器沙箱内即时编译（`esbuild-wasm` / Babel）：增大沙箱加载体积，且无法在服务端保存/发布/后续 MCP 检查阶段做统一硬拦截，否决。

## 4. 独立来源沙箱部署与 `abi-page/1` 桥接协议（Q4、Q8）

干净脱离参考仓 `ai-page-poc/1` 原型命名，构建独立的沙箱构建目标与跨源桥接协议：

- **构建与部署隔离（X07–X09）**：
  - 新增 `apps/web/vite.sandbox.config.ts` → `apps/web/dist-sandbox`（零主站 API 客户端、零认证 Cookie/Token 依赖、零 `@abi/shared` 宿主导入）；
  - 主站加载沙箱 iframe 强制设置 **`sandbox="allow-scripts"`**（**严禁添加 `allow-same-origin`**、不开启 `allow-top-navigation` / `allow-popups` / `allow-forms` / `allow-modals`），确保在开发态与容器态均运行于 **opaque origin (`null`)**，无法触达主站 Cookie、`localStorage` 或 DOM；
  - 配合独立沙箱服务地址：开发态 `127.0.0.1:5401`，Docker Compose `8481`（替换 [default.conf](../../deploy/nginx/default.conf) 现有 M0 503 占位），生产部署可通过 `SANDBOX_PUBLIC_URL` 指向独立域名/子域；
  - **单一响应头事实源**：将沙箱 CSP 与跨源响应头抽取为唯一模块/定义，供 Vite 沙箱 dev 中间件与 Nginx 配置同步消费并由测试钉住一致性：`script-src <sandbox-origin> blob:`、`connect-src 'none'`、`frame-ancestors <host-origin>`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`；静态 ES Module 与 CSS 按 CORS 显式返回 `Access-Control-Allow-Origin` 与 `Cross-Origin-Resource-Policy: cross-origin` 以支持 opaque-origin iframe 加载。
- **严格 Fail-Closed**：当 `SANDBOX_PUBLIC_URL` 未配置、沙箱预检不可达、加载超时或 CSP/来源握手失败时，主站仅渲染受控不可用降级卡片，**严禁回退至主站源直接执行任何生成代码**。
- **`abi-page/1` `MessageChannel` 桥接协议（S10）**：
  - 宿主在 iframe 挂载时生成随机 `sessionNonce`，通过专用 **`MessageChannel`**（传输 `port2`）绑定 `pageId`、`revisionId` 与 `mode: 'preview' | 'view'` 完成握手，避免通过 `window.postMessage` 广播业务数据查询；
  - 双向严格 Zod 4 校验：宿主校验 `event.source === iframe.contentWindow`、`event.origin === 'null'`（opaque origin）且 `protocol === 'abi-page/1'`、`sessionNonce`、`pageId`、`revisionId` 全部匹配；
  - 硬限额：单条请求 JSON ≤ `32 KiB`、单次挂载并发查询 ≤ `6`、单次响应行数 ≤ `2,000`、响应 JSON ≤ `1 MiB`、单次查询超时默认 `15s`（上限 `30s`），组件卸载或切换修订自动通过 `AbortController` 取消在途请求；
  - **消息白名单**：宿主 → 沙箱（`init`、`theme_locale`、`load_bundle`、`query_response`、`reset`）；沙箱 → 宿主（`ready`、`rendered`、`query_request`、`query_cancel`、`runtime_error`）。任何伪造源/nonce、未知消息类型、超长载荷、未声明 `bindingId` 或非法参数均立即拒绝、不执行，且服务端拒绝路径写入脱敏 `Operation Audit`（受频控保护防日志洪泛）。

**Considered Options**
- 在开发/测试阶段强制要求配置 `sandbox.localhost` 独立域名或 `/etc/hosts`：显著抬高本地 `pnpm dev` 与 CI 启动成本，改为 `sandbox="allow-scripts"` opaque origin + 独立端口，并在生产保留 `SANDBOX_PUBLIC_URL` 独立子域能力，兼顾强隔离与开箱可用性。

## 5. 内部发布、三层独立授权与敏感列披露（Q5、Q9）

严格落实服务端三层独立授权裁决（用户查询权限、模型外发策略、页面读者披露），**绝不存在 `admin` 业务超级旁路**：

- **源方披露开关**：在 `abi_data_source` 新增 **`allow_page_disclosure BOOLEAN NOT NULL DEFAULT false`**。所有新建真实业务源默认关闭 **Page Disclosure**，必须由拥有数据源管理权限的人员显式开启后，才允许不具备 `data_source.use` 的页面查看者通过已发布页面读取该源数据。启用或重建合成 **Demo Source**（`abi_demo`）时默认置为 `true`。
- **三层独立运行时裁决（每次 `page_query` 调用均实时复核）**：
  1. **页面查看资格**：查看已发布页须同时具备 `page.view` ∩ `Resource Grant(page, id, 'view')`（页面创建时在同一 PG 事务内为所有者自动授予 `view`/`edit`/`publish`/`delete`；M5 通过既有资源授权接口向其他用户或角色授予 `page:view`）。预览草稿须具备 `page.create` ∩ `Resource Grant(page, id, 'edit')`。
  2. **修订边界隔离**：查看者仅可执行 `abi_page.published_revision_id` 中声明的 `bindingId`；草稿新增或修改的绑定对查看者完全不可见。
  3. **源方披露、范围与敏感列裁决**：
     - 引用数据源必须 `status = 'active'` 且 `allow_page_disclosure = true`（作者预览草稿且该源未开启披露时，可凭自身 `data_source.use` ∩ `Resource Grant(data_source, id, 'use')` 预览）；
     - 绑定 SQL 涉及的全部列必须仍在当前 **Approved Scope** 内（撤权、停用、关闭披露或结构漂移均立即返回 `403`/脱敏错误码且**零数据行**）；
     - **衔接 M4 列级 `egress_mode`**：发布修订校验时**硬拦截**引用了 `egress_mode = 'block_egress'` 列的绑定（防止敏感手机号/邮箱静默泄露或发布后突发断页）；运行期对 `egress_mode = 'masked'` 列按 M4 既有 `masking_rule`（`partial_mask` / `hash` / `redact`）脱敏后返回给无 `data_source.use` 的页面查看者（拥有 `data_source.use` 的作者预览可按自身授权查看）。

**Considered Options**
- `allow_page_disclosure` 在所有数据源上默认 `true`（与 M4 `allow_export` 相同）：虽然减少管理员一次点击，但违背 [architecture.md](../architecture.md)「源方须批准相应披露」的默认拒绝原则，否决。
- 发布页查看完全忽略 `egress_mode`：若管理员误将敏感列以 `block_egress` 加入 **Approved Scope**，开启披露后会直接向无查库权的查看者泄露明文敏感值，否决。

## 6. 乐观锁、自动保存、取消防迟到与修订历史（Q6）

- **乐观锁防覆盖**：`abi_page` 维护单调递增 `draft_version INTEGER NOT NULL DEFAULT 1`。所有草稿写操作（AI 提交、绑定更新、历史恢复、显式检查点）均在 PG 事务内对 `page.id` 取建议锁 `pg_advisory_xact_lock`，并校验 `expectedDraftVersion === currentDraftVersion`；不匹配返回 `409 CONFLICT`（`PAGE_VERSION_CONFLICT`）及最新版本号，前端保留提示、**绝不静默覆盖更新修订**。
- **取消防迟到写入**：AI 页面编辑任务在提交新修订时，于同一数据库事务内复核关联 `abi_agent_task.status` 非 `cancelling` / `cancelled` / `interrupted`，且 `expectedDraftVersion` 未漂移。已取消任务的迟到工具调用一律丢弃并记录脱敏审计事件。
- **不可变修订与前向恢复**：每次 AI 建页/改页成功提交、用户显式保存检查点或发布操作，均生成一条不可变 `abi_page_revision`（单调 `revision_number`）。恢复历史修订采取**前向复制**策略——复制目标历史修订的 `source_files` 与 `query_bindings` 创建新修订、记录 `restored_from_revision_id` 并推进 `draft_version`，**不删除或覆写既有历史**。
- **发布与草稿分离**：仅允许将 `compile_status = 'ok'` 的不可变修订设为 `published_revision_id`（严禁发布编译或安全检查失败的草稿）。后续任何草稿修改均不改动 `published_revision_id`；每次重新打开已发布页均实时调用 `page_query` 获取最新业务数据。

## 7. Pi 页面工具契约、独立预算与 `page-development@1.0.0`（Q10）

- **请求上下文与指纹**：`SubmitTaskRequest` 新增可选 `pageContext?: { action: 'create_from_presentation' | 'edit_page', sourcePresentationId?: string, pageId?: string, expectedDraftVersion?: number }`，并升级 `TASK_REQUEST_FINGERPRINT_VERSION = 3`（保留 `v1`/`v2` 历史任务读取兼容）。
- **工具按需暴露**：仅当用户具备 `page.create`（编辑已有页另需 `Resource Grant(page, id, 'edit')`）且会话处于建页/改页上下文时动态挂载页面工具；纯普通问答模式（无数据源且无 `pageContext`）维持零业务、零页面工具。
- **精细工具集（先暂存编译、再原子提交）**：
  1. `create_page`：创建 `abi_page` 骨架并在同事务授予所有者 `view`/`edit`/`publish`/`delete`；支持从 `sourcePresentationId` 读取探索查询定义作为起点。
  2. `read_page_file`：列出或读取当前草稿虚拟文件、**Query Binding** 列表、`draftVersion` 与最近编译诊断。
  3. `write_page_file` / `delete_page_file`：写入或移除当前任务的暂存工作区缓冲（强制相对 POSIX 路径校验，受文件数与总字节上限约束）。
  4. `upsert_page_binding` / `remove_page_binding`：声明或更新参数化 SQL 绑定，即时执行只读、`SqlScopeGate` 与 `extractNamedParams` 双向校验。
  5. `compile_page`：执行 TS AST 安全门禁与 `esbuild` 虚拟打包，向模型返回行列号诊断供自主修复，**不推进 `draft_version`**。
  6. `commit_page_revision`：在 `pg_advisory_xact_lock` 事务锁内复核 `expectedDraftVersion` 与任务未取消后，原子落盘不可变 `abi_page_revision` 并推进 `draft_version`。
- **独立页面任务预算**：普通问答与 M4 探索保持默认上限不变（`10` 次模型调用 / `15` 次工具调用）；新增页面任务独立默认值 `agent.maxModelCallsPerPageTask = 16`、`agent.maxToolCallsPerPageTask = 25`。
- **脱敏 SSE 事件**：沿用 `v = 1` 信封与严格递增 `seq`，新增 `page.draft_created`、`page.compile_result`（仅脱敏诊断）与 `page.revision_committed`（`pageId`、`revisionId`、`draftVersion`、`compileStatus`）。
- **X06 内置技能**：在 `skills/manifest.json` 注册裁剪版 `page-development/1.0.0/SKILL.md`（SHA-256 校验），仅涵盖 M5 开放的 SDK 原语、格式规范、月度筛选与数据诚信红线，不包含 `@antv/s2` 与 M7 视觉检查引用。

## 8. 精简沙箱 SDK 与 W20（`@antv/s2`）取舍（Q7、Q11）

- **M5 精简 SDK**：
  - `@abi/page-sdk`：`usePageQuery(bindingId, params)`、`formatNumber` / `formatCurrency` / `formatPercent` / `formatDate`、`usePageTheme()`；
  - `@abi/page-charts`：受控 `EChart`（基于既有 `echarts@6.1.0`，跟随明暗主题 CSS 变量、禁外链图片与 `javascript:` 链接、动态 tooltip 文本转义）；
  - `@abi/page-ui`：`PageShell`、`FilterBar`、`MonthFilter`、`SelectFilter`、`KpiCard`、`Card`、`DataTable`（保留高精度 `DECIMAL` 十进制字符串与排序）、`EmptyState`、`LoadingState`、`ErrorBanner`。
- **W20 取舍**：M5 暂缓引入 `@antv/s2` 与 `analysis-table-s2-theme` 透视表引擎，待 M7 或明确多维透视需求时再按需评估引入，保持沙箱体积精简。

## 9. PG 18 迁移规划（`0025`–`0026`）、路由与健康检查（Q12）

严守内置 PG 18 与 `abi_app` 最小权限（无超管扩展，幂等单事务 SQL 迁移，从 `0025` 顺序递增）：

| 迁移文件 | 变更对象 | 核心字段与职责 |
| --- | --- | --- |
| `0025_m5_pages_and_revisions.sql` | 扩展 `abi_data_source`、`abi_agent_conversation`；新建 `abi_page`、`abi_page_revision` | `abi_data_source` 增 `allow_page_disclosure BOOLEAN NOT NULL DEFAULT false`（`demo-source.service.ts` 启用/重建 `abi_demo` 时置 `true`）；`abi_page` 含 `owner_user_id REFERENCES abi_user(id) ON DELETE RESTRICT`、`origin_conversation_id ON DELETE SET NULL`、`source_presentation_id ON DELETE SET NULL`、`status ('draft' \| 'published' \| 'archived')`、`draft_version`、`draft_revision_id`、`published_revision_id`、`published_at`、`published_by`、时间戳；`abi_page_revision` 含 `page_id ON DELETE CASCADE`、`revision_number`（唯一 `(page_id, revision_number)`）、`draft_version`、`origin ('ai_create' \| 'ai_edit' \| 'restore' \| 'manual_checkpoint')`、`restored_from_revision_id`、`created_by_task_id`、`created_by_user_id`、`summary`、`source_files JSONB`、`query_bindings JSONB`、`compile_status ('ok' \| 'failed')`、`compile_diagnostics JSONB`、`compiled_bundle TEXT`、`bundle_sha256 CHAR(64)`、`source_byte_size`、`bundle_byte_size`、`created_at`；`abi_agent_conversation` 增 `active_page_id UUID NULL REFERENCES abi_page(id) ON DELETE SET NULL`。删除页面级联清除修订、置空 `active_page_id` 并同步清理该页 `abi_resource_grant` |
| `0026_m5_page_settings.sql` | 写入 `abi_system_setting` 默认键 | `page.maxSourceFiles=20`、`page.maxSourceBytes=524288`、`page.maxBundleBytes=1048576`、`page.maxBindings=12`、`page.maxQueryRows=500`、`page.queryRowsCeiling=2000`、`page.compileTimeoutMs=10000`、`agent.maxModelCallsPerPageTask=16`、`agent.maxToolCallsPerPageTask=25` |

- **前端路由**（[router.tsx](../../apps/web/src/app/router.tsx)）：`/pages`（页面中心：我创建的 / 获授权已发布、状态标识、续改/删除）、`/pages/$pageId`（已发布页面查看，每次打开实时取数）、`/pages/$pageId/edit`（工作区编辑入口：无活跃关联会话时新建干净会话绑定 `active_page_id`）。
- **沙箱健康检查**：API 配置新增 `SANDBOX_PUBLIC_URL`（浏览器加载地址）与可选 `SANDBOX_INTERNAL_URL`（服务端探测地址），`/health` 的 `checks.sandbox.status` 由静态 `placeholder` 改为真实探测（`ok` / `unavailable`），不可达时前端严格 Fail-Closed。

## 10. M5 明确边界（排除 M6 / M7 / M8）（Q7）

- **M5 包含**：**只读**源码工作区浏览（文件树、TSX/CSS 代码查看、**Query Binding** 检查、编译与安全诊断）、自然语言 + Agent 工具修改与自动保存、修订历史与前向恢复、内部发布、**Resource Grant** 登录查看。
- **M5 明确排除**：
  - **M6**：Excel/CSV 文件供数、个人数据库连接创建、多源结果有界合并、SQL 工作台历史与收藏、`.xlsx` 与图表 PNG 导出；
  - **M7**：人工直接自由编辑 TSX 源码、局部元素选中修改、图片与参考材料、视觉截图检查、多编辑者协作、页面复制、所有权转移、公开外链分享与 iframe 嵌入；
  - **M8**：MCP Server、个人与公共技能管理、独立视觉模型选模、显式长期记忆、用量分析仪表盘。

## 11. 4 层测试、验收矩阵与 CI 接入（Q13）

所有常规与 CI 验证在隔离环境中运行，严禁使用外部生产模型密钥或真实客户样本；真实外部模型与达梦真库状态继续如实标注为 `未验证`。

| 验证层 | 入口 | 必查行为与对账证据 |
| --- | --- | --- |
| 纯单测与组件边界 | `pnpm check` | TS AST 安全门禁（拦截禁入全局/导入/`dangerouslySetInnerHTML`/动态 `import()`）、`esbuild` 虚拟打包与诊断、绑定 `extractNamedParams` 双向校验与 `YYYY-MM`/枚举参数校验、`abi-page/1` 桥接协议伪造源/nonce/超长载荷拒绝、沙箱不可用 Fail-Closed UI、Vite 沙箱中间件与 Nginx 响应头一致性 |
| 隔离 PG 18 + `abi_demo` 集成测试 | `pnpm test:integration:docker` | `0025`–`0026` 幂等与 `abi_app` 最小权限；`allow_page_disclosure` 默认 `false` 与 `abi_demo` 预置 `true`；无 `data_source.use` 查看者仅可读已发布绑定、草稿绑定拒绝；`block_egress` 发布拦截与 `masked` 查看脱敏；乐观锁 `409 PAGE_VERSION_CONFLICT`；事务内取消围栏丢弃迟到 AI 写入；删原会话保留页面且新会话续改不恢复旧聊天；运行期撤权与 `ALTER TABLE` 漂移零行拒绝；脱敏 `Operation Audit` |
| 确定性 AI 评估 | `pnpm test:ai` | 双协议脚本化 Mock 模型跑通 `create_page → write_page_file → upsert_page_binding → compile_page（含 1 次故意报错自修）→ commit_page_revision`，校验出站 HTTP 载荷遵守 M4 **Egress Policy** |
| 非 Mock 全栈 Playwright E2E | `pnpm test:e2e:m5:docker`（接入 `.github/workflows/ci.yml`） | 隔离非超管 PG 18 + `abi_demo` + 构建产物 API/Web + **真实独立 `dist-sandbox` 沙箱服务（含生产响应头与 CSP）** + 本地双协议 Mock 模型，依次实测 [roadmap.md](../roadmap.md) 全部 5 条预览验收：<br>1. 从 M4 月度有效销售额创建带 `YYYY-MM` 月份筛选的页面，筛选前后分别与 `demo-oracle.ts` `BigInt` 精确对账；<br>2. 对话改页、断线刷新恢复工作区、并发旧 `expectedDraftVersion` 返回 `409` 不覆盖、取消活跃编辑不落迟到修改；<br>3. 发布修订 1，继续修改草稿至修订 2，查看者仍见修订 1；经 `abi_demo_owner` 更新业务数据后重开页面获取最新数据；<br>4. 删除原会话，从 `/pages` 进入新会话续改（不复制页面、不恢复已删聊天内容）；<br>5. 授权查看者 vs 无权账号访问、伪造沙箱消息（错 nonce/源/超长载荷）、非法 `bindingId`、无效月份参数、运行期撤权（`page:view` 与关闭 `allow_page_disclosure`）与沙箱不可用 Fail-Closed（断言**零主站直接执行回退**） |

## 总体取舍后果

- 独立 **Page** 资源、不可变 **Page Revision** 与 `allow_page_disclosure` 将会话生命周期、模型外发策略、源库直接查询权与已发布页读者披露四条边界彻底分离，避免权限相互渗透；代价是新增 `0025`–`0026` 迁移与每次 `page_query` 的实时三层复核开销。
- 采用「服务端 AST + `esbuild` 编译 → 存入 PG 18 → `sandbox="allow-scripts"` opaque origin + `MessageChannel` (`abi-page/1`)」链路彻底消除主站凭据暴露与浏览器端编译负担；代价是必须在开发态与 Nginx 容器态维护同一份 CORS/CSP 响应头事实源并由测试严格钉住。
- M5 将人工源码工作区限定为只读浏览并暂缓 `@antv/s2`，将复杂度集中在「探索 → 建页 → 沙箱运行 → 修订 → 发布 → 授权查看」核心闭环，人工代码编辑与高级透视留待 M7 按需补齐。
