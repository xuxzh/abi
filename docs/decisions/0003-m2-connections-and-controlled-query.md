# ADR 0003　M2 连接管理、审核范围与受控查询基线

**已采纳 · 2026-12-31 · 适用范围：M2 及后续数据接入与查询演进**

[词汇表](../../GLOSSARY.md) · [产品](../product.md) · [架构](../architecture.md) · [路线图](../roadmap.md) · [ADR 0001](./0001-product-and-architecture.md) · [ADR 0002](./0002-m1-identity-authz-and-audit.md)

在 M2（连接与受控查询）设计澄清中，我们针对七项后续变更成本高、且脱离上下文易被误解的架构与安全取舍做出如下决定，作为 `ADR 0001` 与 `ADR 0002` 在数据接入与查询层的实施细化。

## 1. 四方言三层纵深只读、真实服务端取消与统一精确数值契约

外部业务查询覆盖 PostgreSQL、MySQL、SQL Server 与达梦 DM8，且所有 **Data Source** 在 M2 收敛为**单目标库模型**（支持库内多 Schema，不引入同连接跨库与 PG FDW 映射，跨源分析留待 M6 有界合并）。

- **三层纵深只读**：
  1. **SQL 静态层**：按方言词法去噪剥离注释与字面量，严格限制单语句 `SELECT` / `WITH ... SELECT`，阻断多语句、写/DDL/锁语法、`SELECT ... INTO`、`FOR UPDATE/SHARE`、MSSQL 四段式链接服务器及各方言高危系统函数（如 PG `pg_read_file`/`dblink`、MySQL `INTO OUTFILE`/`LOAD_FILE`、DM8 `DBMS_*`/`UTL_*` 等）；
  2. **数据库会话/事务层**：PG 在 `BEGIN TRANSACTION READ ONLY` + `SET LOCAL statement_timeout` 下执行并 `ROLLBACK` 结束；MySQL 强制 `multipleStatements: false`、禁用 `LOCAL INFILE` 并在 `START TRANSACTION READ ONLY` + `MAX_EXECUTION_TIME` 下执行后 `ROLLBACK`；SQL Server 配置 `ApplicationIntent=ReadOnly`；DM8 尝试启用事务级 `SET TRANSACTION READ ONLY` 并如实记录能力状态；
  3. **数据库账号层**：配合只读数据库账号与连接检测证据，不将单层正则校验当作唯一防线。
- **参数化、限额、取消与连接池回收**：
  - 后端受控查询接口与四方言编译器统一支持命名参数（`:name` 按方言重写为 `$1` / `?` / `@p1` / DM8 `:1` 按出现顺序重排绑定）。默认 `maxRows = 1000`（上限 `5000`），底层查询 `maxRows + 1` 行以精确返回 `truncated`；默认超时 `30_000ms`（上限 `60_000ms`），连接超时默认 `10_000ms`；单数据源池默认 `poolMax = 5`（上限 `20`）并叠加进程内单用户/全局查询并发限制。
  - 取消通过 `AbortSignal` 端到端传播：PG 经独立短超时连接执行 `pg_cancel_backend(pid)` 并销毁原连接；MySQL 执行 `KILL QUERY <threadId>` 并销毁原连接；SQL Server 调用 `request.cancel()`（TDS Attention）；DM8 受 `dmdb` 驱动限制调用 `conn.close()` 销毁连接并在能力矩阵中显式标注「驱动不支持服务端取消」。配置/凭据变更、停用、删除及进程退出时按配置指纹即时排空旧连接池。
- **跨方言精确数值序列化与 X05 补丁**：四方言对 `DECIMAL` / `NUMERIC` / `MONEY` / `SMALLMONEY` / `BIGINT` 等可能超出 IEEE-754 安全范围的类型**一律以精确十进制字符串返回**，并附规范列逻辑类型；SQL Server 沿用并实测验证 `tedious` 高精度补丁（X05）以避免 38 位小数与货币类型静默丢精度。

**Considered Options**
- 沿用 `report-platform` 仅做词法黑名单、不启用事务级 `READ ONLY`、MySQL 取消仅 `conn.destroy()` 的做法：无法在数据库层拦截 `SELECT write_fn()` 等副作用函数，且 MySQL 服务端慢查询会在客户端断开后继续空转，否决。
- 在 M2 引入 SQL Server 同连接多库与 PG FDW 映射：显著放大连接池键、元数据快照与范围门禁复杂度，且非 M2 必需，否决。

**Consequences**
- `SELECT` 内嵌写副作用函数在 PG/MySQL 引擎层即被拒绝；前端与后续 M4/M5 消费者需按列逻辑类型处理十进制字符串而非假定全部数值为 JS `number`。

## 2. 凭据加密封装（`DATA_SOURCE_SECRET_KEY`）与结构化建连安全边界

- **明密分离与密码学封装**：复用 M0/M1 已校验的 32 字节 base64 `DATA_SOURCE_SECRET_KEY`，采用 Node 原生 `aes-256-gcm`（12 字节随机 IV + 16 字节 authTag），带显式版本前缀（`v1`，预留未来密钥轮换）并以 `dataSourceId + secretKind` 作为 AAD 防止库内密文跨行移植。仅对真正敏感的凭据（密码、未来 TLS 私钥）加密存储；`host`、`port`、`database`、`username`、TLS 模式等非敏感连接元信息以结构化明文存储，并在 Zod 契约层递归禁止连接配置中出现任何敏感键名。所有接口、日志、错误与审计永不回显明文或密文，仅返回 `hasPassword: boolean`。
- **建连与测试连接安全门禁**：
  - 仅接受结构化连接字段，彻底拒绝原始 `connectionString` URL 与自由格式驱动 query 参数；所有字段校验非法控制字符与注入分隔符，驱动层写死安全选项（如 MySQL `multipleStatements: false`、`LOCAL INFILE` 禁用，DM8 白名单 `URLSearchParams`）。
  - 执行 DNS 解析核验（防 DNS Rebinding）：放行企业 RFC1918 私网与内网地址，但**始终硬阻断**云元数据与链路本地/未指定/组播地址（`169.254.0.0/16`、`fe80::/10`、`0.0.0.0/8`、`::/128`），**始终硬阻断**直连 ABI 平台库自身（命中 `PLATFORM_DB_URL` 同主机端口与平台库名），并在 `NODE_ENV=production` 下阻断 `127.0.0.1` / `::1` / `localhost`（开发与测试环境放行本机回环以连接本地容器）。
  - 测试连接端点受限流保护并返回脱敏错误；启用 TLS 时默认校验服务端证书（`rejectUnauthorized: true`），允许管理员针对企业自签内网库显式开启「允许自签证书」并记入 **Operation Audit**。

**Considered Options**
- 沿用 `report-platform` 将 `host`/`port`/`database`/`username` 全部加密：导致列表展示、主机筛选与平台库防自连校验均需全量解密，且缺少 AAD 与密钥版本，否决。
- 像公网 SaaS 一样一刀切阻断 RFC1918 私网 IP：违背 ABI 自托管连接企业内网业务库的核心场景，否决。

**Consequences**
- 数据源列表与安全校验无需解密凭据即可完成；任何对平台库的自连尝试在建连前被阻断，测试连接无法被滥用为无限制内网扫描器。

## 3. 显式列级 Approved Scope、Fail-Closed 静态门禁与结构漂移语义

- **显式列白名单（Default Deny）**：每个 **Data Source** 的 **Approved Scope** 仅持久化显式批准的 `(database, schema, table, column)` 具体列条目，**不提供「允许整表全部列」通配符**。新数据源同步 **Schema Snapshot** 后范围为空；UI 中「全选表内列」落库的是当前快照的具体列名，且默认跳过命中 `sensitive-column-rules`（如 `password`、`phone`、`email`、`id_card`、`ssn`、`address` 等）的敏感列（管理员仍可逐列显式勾选，规则仅作辅助提示不替代授权）。
- **执行期 Fail-Closed 静态范围校验**：所有 **Controlled Query** 发往业务库前，必须通过按方言的范围门禁，扫描全部表引用与列引用（覆盖 `SELECT` / `WHERE` / `JOIN` / `GROUP BY` / `HAVING` / `ORDER BY`）：
  - 仅允许访问 **Approved Scope** 内的表与列；
  - **禁止 `SELECT *` 与 `alias.*`**（放行 `COUNT(*)`），强制显式列名以杜绝上游新增列或未审核列泄露；
  - 对多表 JOIN 下的未限定裸列或无法静态确认归属的复杂语法一律 **fail-closed 拒绝**并返回可操作错误提示。
- **结构漂移处理**：重新同步 **Schema Snapshot** 发现上游新增列时，该列默认拒绝、绝不自动放开；发现已批准表/列被删除或改名时，不自动删除审批记录也不自动映射新名，而是在管理面标注 `drifted / missing`（查询引用时明确拒答），待管理员确认清理或重批。

**Considered Options**
- 仅在表级授权，或允许 `SELECT *` 并在结果返回后于内存裁剪未授权列：无法阻止 `WHERE unapproved_phone LIKE '138%'` 等条件探测侧信道泄露，也违背新增列默认不可见的约束，否决。
- 引入重型第三方全量 SQL AST 解析器覆盖四方言：第三方 JS 解析器对 DM8 与 T-SQL 扩展语法兼容性差，易产生解析器与数据库引擎行为差异；选择与四方言深度对齐的词法/结构范围校验并 fail-closed 更可控，否决。

**Consequences**
- 用户与后续 M4 Agent 必须编写显式列名查询（不能写 `SELECT *`）；换取了严格的列级零泄露与结构漂移免疫保证。

## 4. 无超级旁路的 `manage` / `use` 分离与 M1 `Resource Grant` 复用

严格遵循 `ADR 0002`「无 `admin` 业务超级旁路」与 `Function Permission ∩ (Role Resource Grant ∪ User Resource Grant)` 模型：

- **管理面与使用面严格解耦**：
  - **创建数据源**仅需 **Function Permission** `data_source.manage`；创建成功时在**同一事务**中自动为创建者授予该源的 `Resource Grant(user, creator, data_source, <id>, 'manage')`（**不自动授予 `use`**）。
  - **管理面**（编辑连接/凭据、测试连接、同步原始 **Schema Snapshot**、配置 **Approved Scope**、启停与删除）需要 `data_source.manage` ∩ `Resource Grant(data_source, id, 'manage')`，可浏览完整原始元数据以挑选审核列，但无权借此执行业务查询。
  - **使用面**（查看 **Approved Scope** 目录、执行 **Controlled Query**）需要 `data_source.use` ∩ `Resource Grant(data_source, id, 'use')`（SQL 工作台另须 `sql_workbench.use`），且仅可见 **Approved Scope** 内对象，未审核表列完全不可见。
- **内嵌复用 M1 授权引擎**：数据源详情页提供「访问授权」页签，直接复用 M1 既有 `ResourceGrantsService` 与 `abi_resource_grant`（需同时具备 `role.manage` 才可变更授权，不另建第二套授权表）。
- **停用与删除语义**：停用（`disabled`）立即排空连接池并拒绝新的同步/查询，但保留 **Approved Scope** 与 `Resource Grant`；删除采取**硬删除**，在单事务中级联清理凭据、快照与范围，并自动撤销全部指向该 `resource_id` 的活跃 `Resource Grant` 且写入 **Operation Audit**，事务提交后排空连接池。

**Considered Options**
- 允许具备 `admin` 角色或 `data_source.manage` 的用户自动跳过 `Resource Grant` 并直接查数据：直接违反 `ADR 0002` 与 `docs/product.md` 对管理员业务数据策略独立判定的要求，否决。
- 创建数据源时不自动授 `manage`：会导致首次初始化的管理员在空 `abi_resource_grant` 状态下刚建完数据源即遭遇 403，体验断裂，否决。

**Consequences**
- 管理员新建数据源后可立即完成测试、同步与范围配置，再显式为自己或指定角色/用户授予 `use` 权限开始查询；删除数据源不会在 `abi_resource_grant` 中遗留悬空授权。

## 5. 达梦 DM8（`dmdb`）可选动态加载与缺失优雅降级

经核验 `dmdb@1.0.52452` 商业许可协议原文（`LICENSE` 第 3.1 条「不可再许可」与第 3.3(b) 条禁止任何形式的第三方二次发布/分发），ABI 源码默认依赖与公开构建镜像**不得捆绑 `dmdb`**。

- `apps/api/package.json` 不将 `dmdb` 列为必填依赖，代码库禁止顶层静态 `import 'dmdb'`。
- DM8 适配器在运行时按需动态加载（优先支持通过环境变量如 `DMDB_MODULE_PATH` 指向部署方合法供给的驱动目录，或回退到标准 Node 动态 `import('dmdb')`）。
- 服务端通过方言能力端点（`/api/v1/data-sources/dialects`）如实上报四方言状态；缺少 `dmdb` 或原生加载失败时返回 `available: false, reasonCode: 'DRIVER_NOT_INSTALLED'`，前端置灰达梦选项并说明原因。
- 若数据库中存在既有达梦数据源而实例重启后未供给驱动，API 仍健康启动、其余三方言与数据源列表不受影响，仅对该达梦源发起建连/同步/查询时返回受控 `SERVICE_UNAVAILABLE`。

**Considered Options**
- 沿用 `report-platform` 将 `dmdb` 写入必填依赖并在方言工厂顶层静态导入：违反 `dmdb` 商业二次分发限制，且缺失驱动时会导致整个 API 无法启动，否决。

**Consequences**
- 公开仓库与通用镜像可合规交付 PG/MySQL/SQL Server 开箱即用能力；有权使用达梦的部署方只需挂载或安装 `dmdb` 即可启用第四方言，无需改代码。

## 6. 基础 SQL 工作台边界与复用 M1 `Operation Audit`

- **严守 M2 功能边界**：`/sql-workbench` 定位为单页只读验证工作台，采用轻量 CodeMirror 6 编辑器（语法高亮 + 仅基于当前源 **Approved Scope** 的表列补全 + 可折叠命名参数测试区 + 显式运行/取消按钮 + 结果表格与截断/耗时/错误位置反馈）。明确**不提前引入** M6 的 SQL 历史/个人收藏/导出、M4 的 NL2SQL 衔接或应用内多标签系统。
- **统一审计模型**：所有 **Controlled Query** 执行（成功、权限/范围拒绝、语法或执行失败、超时、取消）及数据源管理/同步/范围/演示源重建操作，统一写入 M1 `abi_operation_audit_log`，沿用既有 `outcome ∈ {'allowed', 'denied', 'failed'}`（超时与取消记为 `failed` 并在 `detail.executionStatus` 标明 `'timeout' | 'cancelled'`），记录 `dataSourceId`、SQL SHA-256 指纹、截断脱敏 SQL、行数、截断标记与耗时——**严禁记录任何查询结果行数据或凭据**。

**Considered Options**
- 沿用 `report-platform` 让 Playground 跳过持久化审计，或在 M2 另建独立的 `query_log`/`slow_query_log` 表：前者留下安全审计盲区，后者破坏 `ADR 0002` 收敛出的两表审计基线，否决。

**Consequences**
- 管理员可在既有 `/settings/audit` 页面统一追溯数据源变更与受控查询记录，且不泄露业务明细数据。

## 7. 内置 PG 18 隔离 `abi_demo` 双角色拓扑与分级验证策略

由于 M0/M1 已将平台应用角色 `abi_app` 加固为 `NOSUPERUSER NOCREATEDB NOCREATEROLE` 且 API 容器无法读取 `postgres_superuser_password`，API 进程不能在运行时执行 `CREATE DATABASE`。

- **隔离演示库与最小权限双角色**：在内置 PG 18 初始化阶段（Compose `deploy/postgres/` 与 `docker-compose.dev.yml` 统一生效，并为已有开发卷提供幂等补齐脚本）预建独立数据库 `abi_demo`（`REVOKE ALL FROM PUBLIC`）及两个最小权限角色：
  - `abi_demo_owner`（`NOSUPERUSER NOCREATEDB NOCREATEROLE`，仅拥有 `abi_demo`，对平台库 `abi` 零权限）：仅在管理员触发「启用 / 重建演示数据源」时用于单事务重建确定性合成表与样本数据；
  - `abi_demo_ro`（`NOSUPERUSER NOCREATEDB NOCREATEROLE`，仅对 `abi_demo` 拥有 `CONNECT`/`USAGE`/`SELECT`，对平台库 `abi` 零权限）：作为 **Demo Source** 的业务查询凭据加密保存。
- **跨里程碑合成数据集**：合成数据预埋 `customers`（含默认未批准的敏感列 `phone`、`email`、`address`）、`products`、`orders`（含已取消订单、多月份与高精度金额）及 `order_items`，默认启用时预填排除了敏感列的 **Approved Scope**，同时服务 M2 受控查询验收与 M4 自然语言问数对账基准。重建或移除 **Demo Source** 仅影响 `abi_demo` 库与该演示源记录，不影响平台账号、授权或真实数据源。
- **三层分级实测与诚实标注**：
  1. **纯单测（`pnpm check`，无活库）**：覆盖加密/AAD/防回显、建连安全门禁、四方言 SQL 只读与列级 **Approved Scope** 门禁、命名参数编译、X05 高精度解析、DM8 缺驱动降级与前端 `fetch` 边界测试；
  2. **真实容器方言集成（`pnpm test:integration`）**：隔离 PG 18 平台库 + 独立 Docker 业务库容器（PostgreSQL 18、MySQL 8、SQL Server 2022）实测元数据、参数、拒写、截断、超时、真取消、连接回收与 SQL Server 高精度数值，并执行达梦缺驱动实测；若缺少真实 DM8 实例或驱动，须在迁移记录与报告中明确标示「达梦真库连接：未验证（缺驱动/实例）」；
  3. **真实全栈 Playwright E2E（`pnpm test:e2e`）**：经真实浏览器验证启用/重建 **Demo Source**、建连外部库、同步元数据、配置 **Approved Scope**（含新增列不自动开放与敏感列跳过）、授权/撤权、`/sql-workbench` 执行与取消及脱敏 **Operation Audit**。

**Considered Options**
- 将 `abi_app` 提权为 `CREATEDB CREATEROLE` 或把超管密码挂载给 `api` 容器：破坏 M0 容器最小权限与密钥分层隔离基线，否决。
- 将演示表直接建在平台库 `abi` 的单独 Schema 中：无法做到数据库级凭据与连接隔离，且违背 `ADR 0001 Q66`，否决。

**Consequences**
- Compose `init-secrets.sh` 需增补 `demo_owner_password` 与 `demo_ro_password` 两个独立秘密文件；演示数据可随时一键安全重建且与平台数据物理分库隔离。
