# ABI 精简版架构审计

**建议先交付一条经过授权的真实数据探索流程，再接页面生成。** 采用独立仓库，沿用 React、NestJS、TypeScript、Zod 与 PostgreSQL 版 TypeORM。复用现有方言执行、会话一致性和沙箱实现，重新组织应用入口、工作台、模型调用与平台持久化。

[模块迁移清单与逐文件引用](./module-migration.md) · 2026-12-31 · 源项目 `report-platform` · `4aca077f7d425eb446efe841537f527c3bbba9de`

> 本文记录静态审计和迁移建议。文中的批次、接口归属和验收条件尚未实施。源路径和行号基于上述提交，便于原项目继续开发时回查。清单 A、W、S、X 分别指后端、前端、共享契约与工程事项。

## 1. 产品范围与第一步

**已确认。** 原项目独立推进。ABI 完整移除传统报表和看板，包括两类 AI 生成、设计、编译、预览、发布、查看、播放、专用账号与相关数据模型。主流程为数据探索、AI 生成页面及使它们可用的独立能力。平台库仅使用 Docker 内置 PostgreSQL，业务库维持 PostgreSQL、MySQL、SQL Server、达梦。AI 执行统一到 Pi。ABI 从新库开始，不接管旧数据、历史会话或旧接口。

**建议的首个里程碑。** 一个管理员在全新部署后创建本地用户，配置一个模型和一份测试业务数据源，明确允许查询其中一张表的部分列。用户能问出一个汇总值，不能读取未授权列。撤回授权，再次追问无法继续取数。用这条流程检验平台配置、权限、Pi 工具、SQL、安全和前端结果，再独立验收其余业务方言。

**首版范围建议。** 先支持页面生成、预览、修改、保存、修订、发布和登录后查看。普通问答、匿名分享、表格导出、Excel、外部参考材料和独立数据集产品的处理见第 6 节。清单中的暂缓和非核心排除项均为建议，未改变原产品。

## 2. 影响迁移次序的发现

### 探索有执行器，生产默认不能查询

- `apps/api/src/config/app-config.schema.ts:262` 将探索开关默认为关闭。`ai-agents/explore/explore-reviewed-scope-registry.ts:134` 的生产登记为空。当前 `docker-compose.yml` 也未显式透传该探索开关。仅改菜单或开关仍没有可查询范围。
- `apps/api/src/ai-core/ai-core-explore-readiness.ts` 还检查迁移、审核范围、技能、执行器和交付条件。`ai-agents/explore/explore-readiness-evidence.ts:79` 读取旧 PG 迁移名 `20261209000200_add_ai_core_schema`。新库必须改查 ABI 自己的迁移事实，不能伪造旧账本。
- 当前入口通过 `ai-core-composition/explore-read-scope.adapter.ts:41` 使用 Playground 资格，执行端在 `ai-agents/explore/explore-runtime.adapter.ts:33` 复用对象可见性。独立 SQL 控制台可暂缓，资格、可见性和只读约束要先拆出。
- **迁移建议**　在数据源管理中提供最小的审核范围录入能力，以一份版本化记录约束库、模式、表、列、必要行条件及可披露内容。配置权与查询权分开。受理、实际取数和交付时都检查授权与范围版本。无登记、范围歧义、结构漂移或撤权时拒绝，不提供“开放全部”兜底。这是 ABI 首次可用所需的产品决策，现有仓库只有登记结构和校验实现。

### 页面、探索和报表已具备不同身份，装配仍然交叉

| 源位置 | 实际关系 | ABI 的处理 |
| --- | --- | --- |
| `apps/api/src/ai-agents/ai-agent-registry.catalog.ts:187–208` | 报表与看板共用一条持久化路径，探索、页面、问答各有身份 | 精简注册表，保留入选目标及当前执行版本 |
| `apps/api/src/report-builder/report-builder.module.ts:411,1192,1529` | 问答、审核登记和探索执行器挂在报表模块 | A20、A21 接管装配及执行调度，独立核对租约失效、取消和重启恢复 |
| `apps/api/src/ai-d02/ai-d02.controller.ts:1840` | 探索单独签发读取范围，页面会话使用空范围，资源校验另有路径 | A22 只保留必要路由和控制事实。页面取数时继续执行专属校验 |
| `apps/web/src/ai-first/ai-first-targets.ts:56–80` | 工作台旧模式把页面和探索映射为 report，Core 已有 page、explore | W17 直接用新目标，删除旧模式回退、旧 URL 和会话分流 |
| `apps/web/src/ai-first/AiFirstPage.tsx:3566–3574` | 旧注释仍称页面走旧通道，创建逻辑实际一律调用 Core | 按调用与测试迁移，工作台只管会话选择和公共交互，业务视图各自维护 |

### 页面刷新恢复可以直接接到 AI Core

`apps/web/src/ai-first/page-authoring/usePageAuthoringSession.ts:594–625` 在回执丢失或刷新时仍查 `reportBuilderApi.getRequestControl`。现有后端依次调用以下方法。

| 代码位置（相对 apps/api/src） | 要保住的行为 |
| --- | --- |
| `report-builder/report-builder.controller.ts:320` | 以会话和客户端请求编号定位 |
| `report-builder/report-builder-session.service.ts:6013–6072` | 校验所有者，区分已找到、未找到和结果待核实 |
| `report-builder/report-builder-persistent-path.service.ts:850–857` | 已委托 Core 读取持久收据 |
| `ai-core/ai-core.service.ts:2558` | 已有 getRequestReceipt，可按 clientRequestId 查找，检查会话所有权 |

ABI 在会话接口中投影必要的受理、取消和待核实状态。现有按 turnId 读取的接口不能覆盖“服务端已受理、浏览器还没拿到 turnId”这一窗口。请求超时后保持原编号，刷新只查询，不自动重提。测试还要覆盖缺失、迟到、并发重试和跨用户读取。由此可以舍弃 32,101 行报表会话文件的大部分实现。

### Pi 已负责部分循环，模型出站仍经 AI SDK

`apps/api/src/ai-native-page/page-agent.ts:590` 与 `ai-agents/explore/explore-pi-loop.ts:99` 都使用 Pi 桥。桥仍调用旧网关的工具接口。页面默认工厂在 `ai-native-page/ai-native-page-planner.service.ts:73`，继续调用 `report-builder/report-builder-model-gateway.ts:99` 的 SDK 注册表。`model-gateway/model-gateway.ts:25` 和 `provider-types.ts:14` 还直接依赖 `ai`。

1. 以现有 `@earendil-works/pi-agent-core` 和 `@earendil-works/pi-ai` 为起点，先让一个目标模型跑通工具往返、流、结构化输出、取消和错误。保留页面所需的图片输入验证。模型能力按供应商与具体端点实测。
2. 由 ABI 保管密钥、核准端点与附加头、控制外发内容、预算、超时和脱敏日志。每次出站计入预算，取消后不发起新请求。工具授权和 SQL 执行始终在服务端。SDK 类型止于模型调用实现。
3. 将页面与探索都接入上述执行路径。删除旧网关包装、legacy 开关、候选试验、`ai` 与 `@ai-sdk/*` 的直接依赖和动态加载。检查最终依赖树，传递残留需逐项解释。原项目的 Pi 模型目录可作参考，不能据此宣称全部供应商已兼容。

### 真正共用的 SQL 执行位置在业务数据源模块

`apps/api/src/ai-agents/explore/explore-runtime.adapter.ts:224` 和 `ai-native-page/ai-native-page-execution.service.ts:386` 都调用 `DataSourceRuntimeService.executeAdHoc`。其实现 `data-sources/runtime/data-source-runtime.service.ts:437–452` 执行方言只读检查，并在同文件处理版本、取消、行数和截断。无需为迁移这两条路径复制整个 Query Gateway。

- 页面需要 `datasets` 内的查询编译、跨库及表列引用校验。反向还有 `data-sources/data-sources.module.ts:8–9` 对数据集持久化、失效逻辑的依赖，以及数据源控制器对页面准入的引用。迁出必要规则，删除旧数据集发布所需的报表版本反查。
- `ai-native-page/ai-native-page-source-policy.ts:25–45` 要求 SQL 类型、启用状态和显式页面许可。执行文件第 160、279 行区分已发布页面逐绑定复验与当前用户的数据源权限。**探索可用、允许 AI 生成页面、允许查看已发布页面是三个独立判断。** 不可用一个数据源开关代替。
- PG 业务库的 FDW 范围、各方言安全规则和 SQL Server 精度单独验收。锁文件与 `patches/tedious@20.0.0.patch` 共同检查，避免更新依赖后静默损失数值精度。

### 看似旧的模块仍有页面依赖

| 容易误判的内容 | 证据和处置 |
| --- | --- |
| 删除旧 PoC 时连带移除沙箱协议 | `apps/web/src/ai-native-page/runtime/sandbox/SandboxApp.tsx:24–27` 消费 AI_PAGE_POC_PROTOCOL 等常量。`apps/web/vite.sandbox.config.ts:12,81`、`vite.config.ts:10` 引用带旧名的安全头脚本。S10、X07 同批迁移主站、沙箱和测试，W28 旧样本不进生产 |
| 去掉看板后清理全部图表依赖 | 页面自身仍用 ECharts、AntV S2 及 W20 的分析表主题。以实际引用裁剪。检查沙箱渲染和隔离，不以主站能打开作为验收 |
| 删除旧导出模块 | `apps/api/src/ai-native-page/ai-native-page.service.ts:320–321` 引用导出限额和速率限制。保留页面导出时迁走这两项，去掉传统报表导出与下载票据 |
| 名称相似的两套技能 | `apps/api/src/ai-generation-skills/generation-skill.registry.ts` 属于旧生成路径。`ai-skills/skill-catalog.registry.ts:62–66` 登记了页面与探索技能，需连同实际资产、摘要和版本一起迁移。zentao-report 属于页面外部集成，单列决策 |
| 全量复制共享包 | `packages/shared/src/api-envelope.ts:3,6,11` 引入报表编辑、编译及生成契约。`page-registry.ts:126–152` 是旧系统菜单。`packages/shared/non-deployment-test-contracts.mjs:22` 还依赖根验证脚本。重建导出清单，按留用流程双端校验 |
| 直接复制启动代码、日志与授权 | `apps/api/src/main.ts:23–33` 包含授权模型、通知回退预检和旧路径中间件。授权模块加载报表仓储，AI 请求日志还引用页面诊断。保留必要安全检查，拆开业务解析、通用日志写入和启动依赖 |

## 3. 持久化和交付

### PostgreSQL 从新基线起步

原项目 `apps/api/src/database/migrations/manifests/postgres-core.json` 有 129 项冻结迁移。原历史保持原样。ABI 根据实际选用的表、索引、约束和权限重建首版基线，后续版本仍须支持标准升级。下表是审计入口，最终 DDL 随实施验证。

| 数据范围 | 原表或代码线索 | 迁移选择与核对点 |
| --- | --- | --- |
| 身份与设置 | app_user、user_session、platform_role、platform_resource_grant、system_setting | 精简本地账号与授权。保留唯一性、会话撤销、资源归属与初始化幂等。移除专用账号、报表可见设置和历史白名单 |
| 业务库 | data_source、data_source_secret、data_source_schema_snapshot 及状态表 | 保留凭据隔离和快照失效。探索范围持久化为新设计，业务库地址仍由用户维护 |
| AI | ai_provider_config / secret、ai_skill_*、ai_request_log_* | 密钥与公开配置分离，按选用功能保留技能版本、日志摘要与清理周期 |
| 会话执行 | ai_core_conversation、turn、request_receipt、request_key、execution、dispatch_outbox 等同前缀表 | 新建目标约束。保留请求键唯一性、轮次顺序、执行认领、工作区版本和取消恢复。operation、human_action、work_binding 等逐一按留用流程定夺，先验证重启恢复 |
| 页面 | ai_native_page、同前缀 revision、version、deletion 以及 ai_page_workspace | 页面身份独立于会话。区分编辑修订和发布快照，删除会话后已保存页面仍可查看和续改。share、external_menu 随功能选择 |
| 不进入新基线 | report_*、board_*、ai_report_*、ai_board_*、ai_builder_operation_commit、旧配置恢复及旧 Assistant 表 | 按新实体清单建库，反查外键、枚举、索引、触发器、后台任务、初始权限和菜单，禁止通过空表满足旧依赖 |

原 `database/orm/platform-orm-entities.ts` 中有 12 处对旧目录的直接引用。仅保留 PG 配置、事务与必需实体。平台专用 `typeorm-dm`、达梦迁移、双方言选择、占位连接、adopt/接管和外部平台地址全部排除。**不能按 dm 关键字全删**，业务驱动仍在 `apps/api/src/data-sources/dialects/dmdb/`。四方言能力登记见 `dialects/dialect-registry.factory.ts`。

### 单一 Docker 部署

1. 给 ABI 独立的 Compose 名、卷、端口和密钥。现有 `docker-compose.yml:13–39` 使用原项目名称、可选 embedded-db 和原宿主目录。改为必需的 postgres:18，内部固定服务名，持久化到 `/var/lib/postgresql`。不将平台库端口暴露到宿主，不向用户提供 PLATFORM_DB_URL、方言或外部托管选项。
2. 空环境一次命令启动。首次生成并持久化数据库、登录签名和凭据加密所需的独立随机密钥，设置首个管理员，避免通用默认口令。参考 `deploy/postgres/01-harden-app-role.sh` 的初始化与降权。数据库就绪后执行独立迁移，成功后启动应用，迁移失败明确停止。重启不重置数据或密钥。
3. 保留主站与独立来源沙箱、CSP、事件流和模型/业务库受控出站。单一部署入口可以编排多个容器。原 `Dockerfile.web:65–94` 还带站点、API 测试、CONTEXT 和 ADR 输入。`Dockerfile.api:78–93` 含 Chromium、中文字体与沙箱构建物。按页面视觉检查和参考采集实测裁剪，不提前删除浏览器依赖。
4. 备份内置 PG、必要文件卷及可恢复的加密密钥。使用新隔离卷验证恢复、升级、异常中断、原项目与 ABI 同时运行互不影响。配置真实模型和业务数据源是安装完成后的用户操作。

**公开镜像有一项明确限制。** 当前本机安装的 `dmdb@1.0.52452` 许可文件 `apps/api/node_modules/dmdb/LICENSE` 第 3.3(b) 条限制向第三方分发。驱动当前在 `dmdb.adapter.ts:1` 静态导入且由方言工厂装配，关闭开关不能移除镜像中的包。发布前核查另行授权。未确认可再分发时，公开镜像排除驱动，由有权使用的部署方在同一 Compose 方式下提供，缺驱动仅关闭达梦业务连接。若要求公开镜像默认包含全部四驱动，需先解决授权。还需核实源代码及素材开放权、第三方声明、内部域名、配置、凭据和客户样例。此处未进行完整法律审查或全历史敏感信息扫描。

## 4. 建议的实施次序

每批交付一个可操作结果。先用原有测试描述保留行为，逐步替换绑定旧实现的断言。批次只表达先后关系，清单中的“重写”不要求重做已有算法。

| 批次 | 前置与主要编号 | 要完成的行为 | 失败条件举例 |
| --- | --- | --- | --- |
| 1　最小平台 | 独立目录。X01–04、A01–13、A30、S01–05、W01–14 | 空 PG 启动，登录、刷新、配置与资源授权。Web 可先只接最小登录和管理路径 | 启动仍依赖原仓文件、旧角色、DM 或外部平台地址 |
| 2　业务库 | 1。A14–16、A18、W15、S06–07、X05 | 先用一份独立测试业务库跑通结构读取与限量只读查询，逐一验证其余方言 | 模型可绕过安全检查、凭据泄漏、SQL Server 数值失真 |
| 3　Pi 与会话 | 1，集成时需 2。A19–27 中通用部分、A50、S08–09、W16–17、X06 | 单模型工具循环、技能、回执查询、重试预算与日志。可用无业务权限的测试对话验证 | 仍需 SDK 包装、刷新重复提交、取消后继续请求 |
| 4　数据探索 | 2、3。A17、A21、A24、W15、W17 | 范围分配、探索开通、结构读取、受控查询、结果披露及撤权。只保留当前 Pi 执行路径 | 无审核范围也能查询，已撤权仍可读，默认配置无从开通 |
| 5　生成页面 | 2、3，建议在 4 后集成。A22、A28–29、W17–20、S10–11、X07 | 生成、预览、保存、续改、发布、查看。可独立于探索授权使用 | 仍需报表控制器、会话删除导致页面丢失、沙箱能绕过取数授权 |
| 6　交付 | 各批功能。A63、W35、X08–12 | 单命令部署、重复启动、备份恢复、升级、四方言与真实模型验收，复核镜像物料 | 缺任一必需实测、仍依赖旧项目或未解决驱动分发条件 |

**首批最小切口**　只做 X01、X03、X04 与 A01–09、S01–04、W01–05 的必要部分。验收路径为启动、创建管理员、登录、刷新、创建受限用户、越权请求被拒、重启后再登录。无需先移植完整后台、模型管理或 AI 工作台。

## 5. 优先复用的测试证据

下列为原项目可参考的测试文件，未在本次审计中执行。迁移时优先复用输入、业务结果与拒绝条件，重新绑定 ABI 的实际接口。

| 保护面 | 原项目测试线索 | ABI 要额外验证 |
| --- | --- | --- |
| 身份与权限 | `apps/web/src/auth/__tests__/jwt-not-persisted.test.tsx` | 刷新和多账号切换，直接访问受限 API，401 与 403 分开处理 |
| SQL 与精度 | `apps/api/src/data-sources/dialects/dialect-safety.contract.spec.ts`、`mssql/tedious-precision.spec.ts` | 四种隔离业务库分别跑连接、元数据、参数、拒写、截断和取消。PG 平台库通过不计入业务库 |
| 探索 | `apps/api/src/ai-agents/explore/explore-scope.spec.ts`、`apps/api/src/database/testing/postgres-explore-readiness-session.integration.spec.ts` | 用新迁移和真实范围登记启动。敏感列、位置歧义、结构变更、执行中撤权全部拒绝 |
| Pi 与出站 | `apps/api/src/model-gateway/custom-provider-endpoint-policy.spec.ts`、`apps/api/src/ai-native-page/page-model-retry-budget.spec.ts`、`page-tool-argument-failure.spec.ts` | 假模型验证预算、拒绝与取消。真实端点核对流、工具、结构化响应、图片、异常和日志 |
| 页面与会话 | `apps/api/src/ai-native-page/ai-native-page-session-restore.spec.ts`、`apps/web/src/ai-first/ai-first-turn-cancel.test.tsx` | 模拟受理后断线、刷新及重启，核实单次执行、修订身份和迟到取消 |
| 沙箱与发布 | `apps/web/src/ai-native-page/runtime/bridge/page-bridge.spec.ts`、`sandbox-headers.spec.ts`、`apps/web/src/pages/__tests__/PageViewerPage.test.tsx` | 用部署后的两个来源实际生成和查看页面，验证错误来源、过期消息、跨绑定请求、归档和撤权 |
| 完整流程 | `apps/e2e/src/web/ai-first-explore.web.e2e-spec.ts:297`、`ai-native-page-central-edit.web.e2e-spec.ts:115` 均拦截 API | 保留交互回归。另跑无拦截的真实登录、查询、生成、修改与重开页面，核对持久化与审计 |

整体验收还应检查依赖树、镜像内容、初始 SQL、路由、权限、工具清单和后台任务。拒绝旧目标输入，禁止静默回退。不要使用简单的 report、board、dm 或 poc 字符串零命中作为完成标准，页面视觉检查、沙箱协议及业务达梦有合法引用。

## 6. 有待产品决定的范围

| 决策 | 当前建议 | 需要决定的时间与影响 |
| --- | --- | --- |
| 探索范围由谁维护 | 首版由管理员在数据源上显式授权，未配置时给出开通提示 | 第 2 批前。影响表结构、操作审计和第 4 批的主路径 |
| 普通问答是否正式开放 | 可以用来测试模型连通性，生产上线单独决策 | 第 3 批前。原 `apps/api/src/ai-core/ai-core-chat-capability.service.ts:85` 还受开发环境限制 |
| 数据集、SQL 控制台、REST、字典 | 先保留主流程依赖的查询、结构和安全行为，完整管理功能暂缓 | 第 2 批前。REST 为 HTTP 数据源，和保留的四种 SQL 方言分开评估 |
| 分享和表格导出 | 登录后查看优先。若需公开分享，单独验收失效、参数、逐绑定授权及导出限制 | 第 5 批前。影响分享表、匿名路由及额外 CSP |
| Excel、图片与网页参考、视觉检查、样例 | 按真实使用频率决定首发范围，不自动删减现有页面能力 | 第 5 批前。影响文件卷、备份、浏览器依赖、模型图片能力和外发策略 |
| MOM、禅道、外部菜单与旧品牌 | 通用版建议排除，公开前复核内嵌地址和资产来源 | 账户、页面和发布批次。避免复制内部接口和客户数据 |
| 四方言的公开交付 | 保留四种适配，先确认达梦驱动分发许可。无额外授权时由部署方合法提供 | 发布前。可能影响“一条命令即包含全部驱动”的承诺 |

## 7. 证据范围与复核口径

| 源码范围 | 一级目录 | 计入 TS/TSX | 物理行 | 从集合外指向旧目录的引用 |
| --- | ---: | ---: | ---: | ---: |
| apps/api/src | 62 | 1,316 | 437,479 | 46 个文件，101 处 |
| apps/web/src | 34 | 1,048 | 286,145 | 8 个文件，34 处 |
| packages/shared/src | 1 个子目录及根文件 | 285 | 97,016 | 按契约分组另审 |
| 总计 | — | 2,649 | 820,640 | 54 个文件，135 处 |

- 以 Git 跟踪文件为准。统计三个 src 下的 .ts 和 .tsx，排除文件后缀 .test、.spec、.integration、.fixture、.stories、.e2e、.d 以及 test、tests、testing、fixtures、test-fixtures、`__tests__`、`__mocks__`、`__fixtures__` 目录。目录清单仍保留测试支撑。物理行含注释、空行及部分原型，不能视作纯生产代码量。
- 旧目录集合明确限定为 A45–A61 和 W29–W30。它们共含 706 个文件、270,822 行。A50 内有必须提取的能力，其他目录也夹有旧逻辑，**这组数值不能直接当成可删除规模**。
- 用 TypeScript 6.0.3 语法树统计 import、转导出、类型导入、字面量动态 import 与 require。解析相对路径、Web 的 `@/`、.js 对应的 TS 源文件和目录 index。每个集合外指向集合内的语句按引用位置计一次，包含类型引用和根装配。附录给出源文件和行号。未纳入包级再导出传播、依赖注入令牌、动态拼接、SQL 字符串及运行期权限数据，关键路径另作人工追踪。
- 工程及共享契约按职责归组，覆盖全部计入的共享文件。审计对主要装配、关键实现、测试样例和部署配置做了定向阅读，没有逐行审阅所有文件。本次没有执行构建、模型调用、数据库、浏览器业务流程、容器或正式验收。
