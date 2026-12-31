# ABI 正式模块迁移清单

[产品](./product.md) · [架构](./architecture.md) · [路线图](./roadmap.md) · [迁移清单](./migration.md) · [决策记录](./decisions/0001-product-and-architecture.md)

**迁移执行中 · 2026-12-31 · M0–M4 已完成迁入与实测验收**

独立仓库按模块选取代码和行为测试。保留原项目继续开发，不合并两仓历史。先找目标用户行为和授权约束，再决定需要迁入的实现。表中的“不迁”只影响 ABI 的范围，不删除原仓库任何内容。

## 取证版本与使用方法

| 标识 | report-platform 提交 | 用途 |
| --- | --- | --- |
| B0 | `4aca077f7d425eb446efe841537f527c3bbba9de` | 初始[架构审计](./architecture-audit.md)与[旧清单、引用行号](./module-migration.md)，只作历史取证 |
| B1 | `7a490a34caf6b44fd19a038b223b702918ea1db4` | 本表全部 132 项的审阅基准。实施时每项单独登记实际选取的完整 SHA |

延续原有 128 项编号，增加 A64、W36、S15、X17。复用 3 项，按职责提取 57 项，重写 23 项，不迁 44 项，暂缓 5 项。复用仍要检查依赖、行为与许可。重写以可观察行为为验收依据，暂缓项无首版交付承诺。若有多批次，先满足首个消费者，再按路线图补齐。新功能没有旧模块时以[新增能力](#新增能力)为准。

- B1 按初始审计的 Git 跟踪 TS/TSX 口径重新扫描。后端 63 个一级目录、1,368 个文件，前端 35 个一级目录、1,052 个文件，shared 共 293 个文件。计入总数 2,713，共 835,779 个物理行。根入口覆盖直属文件，测试目录的 0 表示被统计规则排除。工程行不计入源码总数。
- 共享契约按主用途归组，S06 增补 `sensitive-column-rules.ts`，S15 为七个 `page-mcp*.ts` 协议文件。数量用于定位来源，不代表迁入规模。
- B1 集合外指向 A45–A61、W29–W30 的直接引用仍为 54 个文件、135 处，含类型引用。旧清单附录行号只适用于 B0，实施时按实际 SHA 检查依赖注入、共享导出、SQL、权限、后台任务与资源文件。
- 本清单以已确认的 Q1–Q76 更新初审建议。例如问答与 SQL 工作台保留，分享、表格导出、文件分析进入首版，独立数据集、动态菜单、字典后台、REST 业务源和旧标签页排除。批次统一采用 M0–M9。

## B0 至 B1 的三个变更

| 原提交 | 实际增量 | 迁移影响 |
| --- | --- | --- |
| `4d9230375` | 表格行悬停时序号列背景修正 | W08 选取通用表格与交互测试，跳过传统报表的渲染器 |
| `95d148710` | 页面 MCP、远程工作区、授权、目录、预览、草稿、共享契约与 CLI | A64、W36、S15、X17 及 A36、W27、S06、A04。PG 核心清单从 129 项变为 134 项，仍按新实体重建 ABI 基线 |
| `7a490a34c` | 视觉修订区分功能请求和展示修改 | A28 保留“新增筛选不能进纯视觉路径”“饼图可改环形图”“样式修改不能偷改查询或交互”回归 |

### MCP 需要先拆开的依赖

- `apps/api/src/page-mcp/page-mcp-capabilities.ts` 列出 16 个现有工具，横跨能力发现、目录、只读 SQL、工作区、页面拉取、编译检查、预览及草稿提交。这是候选实现，不代表 ABI 已承诺沿用同名工具、令牌格式和所有端点。
- 能力说明直接引用 `page-lab.contract.ts`，预览实现依赖 Page Lab 静态检查，Web 远程预览依赖 `page-lab-query.ts`。把共用检查与消息规则放回页面能力，不能因此启用开发实验室。
- 旧草稿提交直接引用 ORM 页面实体与仓储。ABI 的远程请求、AI 工具和手工编辑共用页面写入、冲突检测和校验。保留客户端身份、操作范围、撤权、敏感字段和审计测试。客户端授权不等于数据外发授权。
- 独立 CLI 仅作协议行为参考，优先让标准 MCP 客户端接入。开发用 Page Lab 服务和通用 MCP Client 均不随迁。

## 优先拆分的交叉依赖

| 行为 | 原实现线索 | 拆分后的验收 |
| --- | --- | --- |
| 刷新核对请求 | W17 的 `usePageAuthoringSession.ts` 仍经 A50 读收据，A19 已有 `getRequestReceipt` | A22 直接提供按客户端请求号查询的受控接口。丢失受理响应也不会重复执行 |
| 探索可用性 | `explore-reviewed-scope-registry.ts` 生产登记为空，`explore-readiness-evidence.ts` 查询历史迁移名 | A14、A17、A21 先接新范围与结构检查，A24 再基于 ABI 实际就绪事实开放 |
| Agent 出站 | 页面和探索的 Pi 桥仍调用旧网关。页面默认模型工厂与 SQL 错误处理从 A50 取用 | A25 独立接入 Pi AI，A21、A28 共用受控出站，不加载 AI SDK |
| 页面取数 | `DataSourceRuntimeService.executeAdHoc` 承接两条主流程，A16 还有查询编译、来源和引用校验 | 保留方言检查、授权、限量、撤销和取消。无需报表发布或独立数据集表 |
| 沙箱与导出 | W18 仍消费带 PoC 名称的协议和安全头，A28 直接使用 A29 的限额和频率控制 | 保留所需行为后重命名。主站、API 检查与沙箱联合验证，清理原型与传统导出 |
| PG 与驱动 | 平台 ORM 在方言判断前加载 typeorm-dm，业务驱动工厂又静态引入 dmdb | 去除前者，业务驱动按供给加载。无再分发授权的镜像不得含受限驱动，缺驱动仍可启动 |

## 新增能力

下列内容补足原实现与目标产品的差异。沿用对应编号定位相关来源，不在 132 项上重复计数。

| 里程碑 | 要补齐的目标行为 | 相邻来源 |
| --- | --- | --- |
| M0–M1 | 独立启动、新基线、一次性管理员凭据、邀请、内置角色和固定导航 | A01–A09、A30、W01–W06、X01–X04 |
| M2、M4 | 界面授权、语义目录、指标口径、三档外发与合成演示库 | A14–A18、W15、S06、X14 |
| M3–M5 | 统一 Agent 会话、工作区转换、富分析结果与页面直接查询定义 | A19–A28、W16–W19、S08–S11 |
| M6 | CSV 与文件探索、有界多源结果合并、来源归属和轻量导出 | A14、A28–A29、W15、S07 |
| M7 | 局部与源码编辑、协作、独立披露策略、默认关闭匿名导出、分享再确认 | A08、A28、W17–W19、X09 |
| M8 | 技能归属、显式记忆、模型实测能力和外部 Agent 的语义及披露控制 | A23–A27、A64、W13、W36、S15 |
| M9 | 备份补齐文件源与密钥恢复、双架构镜像、通用 CI 和公开许可审查 | X05、X08–X16 |

## 逐项迁移记录

每个开始迁入的编号，都在本节按实际批次登记。参考提交固定后，原仓后续变化由维护者逐项评估。原始代码改编既要记录来源，也要保留适用的版权与许可声明。

| 编号与里程碑 | 实际来源完整 SHA 与路径 | 选取、重写或舍弃的行为 | ABI 落点与变更标识 | 行为证据与未覆盖项 | 权属或许可核对 |
| --- | --- | --- | --- | --- | --- |
| X01、X12（M0） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`apps/api/package.json`、`apps/web/package.json` | 重写工作区、锁文件、TS 基线、极简 ESLint flat config、CI 托管 workflow 与 `scripts/dev.mjs`；全仓统一纯 ESM、`pnpm@12.18.0`、Node 24；舍弃 `build-target.mjs`、30+ `check:*` 脚本、内部 Runner | `package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`eslint.config.mjs`、`AGENTS.md`、`CODING_STANDARDS.md`、`scripts/dev.mjs`、`.github/workflows/ci.yml`（branch `fix-m0-review`） | `pnpm check` 通过（lint / typecheck / 25 单测 / build）；GitHub Actions 未在远端触发 | 原创重写，待 M9 统一法务复核 |
| S01、S04（M0） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`packages/shared/src/api-envelope.ts`、`packages/shared/src/postgres-platform-contracts.ts` | 重写精简 HTTP 信封/错误码/分页/健康契约（移除报表/看板/编辑任务字段）；复用 PG 18 主版本解析逻辑 | `packages/shared/src/http.ts`、`packages/shared/src/postgres.ts`、`packages/shared/src/index.ts` | `packages/shared` 单测 6/6 通过 | 待 M9 统一复核 |
| A01、A02、A03、A05（M0） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/main.ts`、`apps/api/src/common/trace-store.ts`、`apps/api/src/common/request-context.ts`、`apps/api/src/config/app-config.schema.ts`、`apps/api/src/health/health.controller.ts` | 重写 NestJS 纯 ESM 最小入口、配置 Zod 校验（支持 `*_FILE`、生产仅允许内置 `postgres` 且拒绝 `?host=`/`?hostaddr=`、无 DM/REST/MOM 开关）与 `/health`；提取 AsyncLocalStorage `traceId` / 请求对象隔离与独立脱敏工具 | `apps/api/src/main.ts`、`apps/api/src/app.module.ts`、`apps/api/src/core/{config,http,health,security}/` | 单测 17/17 通过；Compose 实测 `/health` 返回 200（`model: not_configured`、`sandbox: placeholder`） | 待 M9 统一复核 |
| A04、X03（M0） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/database/orm/platform-orm-data-source.ts`、`apps/api/src/database/migrations/postgres-migration-lock.ts` | 重写极简 PG 18 迁移执行器（`pg` + 独立建议锁 `0x41424901` + `abi_schema_migrations` 账本 + 单文件单事务 + SHA-256 校验和 + PG 18 主版本校验，仅 `status`/`apply`）与 `0001_init.sql`；舍弃 `typeorm-dm`、`adopt`、`frozen-manifest`、Prisma 校验和与 `pgcrypto` | `apps/api/src/core/database/`、`apps/api/src/core/database/migrations/0001_init.sql` | 真实 PG 18 集成测试 4/4 通过（幂等、非超管、双 OS 进程建议锁并发互斥、回滚与篡改拒绝） | 原创重写，待 M9 统一复核 |
| W01、W07、W09、X02（M0） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`packages/design-tokens/tokens.css`、`apps/web/src/features/theme/theme-provider.tsx` | 重写 React 19 + Vite 8 + Tailwind v4 最小诊断页与 HTTP 客户端；设计变量直接迁入 `apps/web/src/index.css`（取消独立 design-tokens 包）；复用 `ThemeProvider` 行为并改键名为 `abi-theme` | `apps/web/src/main.tsx`、`apps/web/src/index.css`、`apps/web/src/app/`、`apps/web/src/lib/http.ts` | 单测 2/2、Vite 8 构建（307.84 kB JS / 11.88 kB CSS）与 Playwright 实测通过 | 待 M9 统一复核 |
| X04、X08、X09、X11（M0） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`docker-compose.yml`、`Dockerfile.api`、`Dockerfile.web`、`deploy/postgres/01-harden-app-role.sh`、`deploy/nginx/` | 重写 3 常驻（`postgres`、`api`、`web`）+ 2 一次性（`init`、`migrate`）Compose 拓扑；采用 named volumes + 分层权限密钥文件（`abi_secrets_db`/`abi_secrets_app`）；PG 18 保留 `postgres` 为引导超管并创建独立最小权限 `abi_app`；Nginx 合并主站 + API/SSE 代理 + 独立沙箱占位端口（8481）；M0 API 镜像暂不装 Chromium/中文字体；新增最小 Playwright smoke | `docker-compose.yml`、`docker-compose.dev.yml`、`Dockerfile.api`、`Dockerfile.web`、`deploy/init/init-secrets.sh`、`deploy/postgres/01-harden-app-role.sh`、`deploy/nginx/default.conf`、`apps/e2e/` | Compose 冷启动/重启幂等/迁移失败阻断/密钥隔离/角色权限/沙箱 503 隔离全部实测通过；Playwright smoke 1/1 通过；双架构 Linux 镜像构建留待 M9 | 原创重写，待 M9 统一复核 |
| A04、A11、A13、S01、S02、S03、S05（M1-1） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/database/`、`apps/api/src/logging/`、`apps/api/src/i18n/`、`packages/shared/src/{api-envelope,authorization,user,login-identity,i18n}.ts` | 将平台库收敛为单一 TypeORM `DataSource`（共享连接池、禁用 `synchronize`/`migrationsRun`、提供 `runInTransaction` 与参数化 SQL）；通过独立 SQL 迁移落盘 M1 全量表与 3 个内置 Role、5 项默认系统设置；提取脱敏结构化日志与递归凭据脱敏；确立简中/英文语言解析、`RATE_LIMITED` / `messageKey` 错误信封、13 项规范 `Function Permission` 与资源动作矩阵；舍弃 `typeorm-dm`、`account_kind`、`mom`、旧报表/看板/字典词条 | `packages/shared/src/{http,i18n,authz,system}.ts`、`apps/api/src/core/{database,clock,logging,security,http}/`、`apps/api/src/core/database/migrations/0002_m1_identity_authz_audit.sql`、`apps/api/src/core/database/entities/`、`apps/api/src/system/audit/audit-write.service.ts`（commit `2e14dab`） | 纯单测覆盖共享契约、词条 100% 对齐、脱敏与时钟；真实 PG 18 集成测试 `m1-foundation.spec.ts` 4/4 通过（幂等迁移、单池事务回滚、审计脱敏） | 原创重写，待 M9 统一复核 |
| A06、A07、W04、W07（M1-2 / M1-3） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/auth/`、`apps/api/src/users/`、`apps/web/src/{auth,api}/` | 重写一次性 Bootstrap Token 引导（PG 事务 + `timingSafeEqual` 哈希校验 + 永久 `409 CONFLICT`）、Node 内置 `crypto.scrypt` 密码哈希、短效内存 HS256 Access JWT + 轮换式 `HttpOnly` Refresh Cookie（重放吊销整族 `token_family_id`）、逐请求 DB 会话/启用状态核验与滑动窗口限流；补齐个人资料、语言偏好同步、改密（同事务撤销其他会话并轮换当前令牌）与多端会话自助注销；前端实现内存态 `sessionGeneration`、单飞 401 刷新及退出/换号清缓存；舍弃 8h Cookie JWT 回显与专用账号重定向 | `packages/shared/src/auth.ts`、`apps/api/src/core/config/app-config.ts`、`apps/api/src/identity/{password,session,rate-limit,auth}.service.ts`、`apps/api/src/identity/{auth,setup}.controller.ts`、`apps/web/src/{stores/auth-store.ts,stores/session-reset.ts,lib/http.ts}`、`apps/web/src/features/{auth,profile}/`、`docker-compose.yml`、`scripts/dev.mjs`（commits `c1d1ea7`、`81f1d52`） | 真实 PG 18 集成测试 `m1-bootstrap-auth.spec.ts`（2/2）与 `m1-profile-sessions.spec.ts`（3/3）通过；Web `fetch` 边界测试覆盖引导分流、单飞刷新、换号隔离与自助改密会话管理 | 原创重写，待 M9 统一复核 |
| A08、A30、W02、W03、W05、W08、W10、W11、W12（M1-4 / M1-5） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/{authorization,navigation}/`、`apps/web/src/{routes,navigation,authorization,components,lib,i18n,assets}/` | 重写服务端实时权限并集守卫、全局 `FORBIDDEN_AUDIT_HOOK` 拒绝审计（`outcome: 'denied'`）、不可变内置角色（`admin`/`creator`/`viewer`）与末位活跃 Admin 防锁死守卫；完整落地 `Function Permission ∩ (Role Resource Grant ∪ User Resource Grant)` 引擎与管理视图（仅 `data_source`/`page`，无 `admin` 业务超级旁路）；按服务端 fail-closed `Navigation Capability` 驱动固定折叠左栏、Viewer/Creator 落点与 403 不登出刷新；引入 TanStack Router/Query、Zustand、i18next 与基础 UI 原语（5 命名空间）；舍弃动态菜单树、`super_admin` 旁路、`ADMIN_USERS` 白名单与旧报表/看板命名空间 | `packages/shared/src/{authz,resource-grants}.ts`、`apps/api/src/core/http/forbidden-audit.hook.ts`、`apps/api/src/identity/{authorization,roles,resource-grants}.service.ts`、`apps/api/src/identity/{roles,resource-grants,nav}.controller.ts`、`apps/web/src/{app/router.tsx,components/ui/,i18n/,stores/ui-store.ts}`、`apps/web/src/features/{shell,roles,resource-grants}/`（commits `f01c7fd`、`4d5de59`） | 真实 PG 18 集成测试 `m1-authz-roles-nav.spec.ts`（1/1）与 `m1-resource-grants.spec.ts`（4/4）通过；纯单测覆盖权限矩阵、资源动作校验与词条键 100% 对齐；Web `fetch` 边界测试覆盖导航落点、角色 CRUD、资源授权与 403 行为 | 原创重写，待 M9 统一复核 |
| A07、W06（M1-6） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/users/`、`apps/web/src/users/` | 重写本地 User 分页检索、创建/编辑、停启与重置密码（停用与重置同事务撤销全部活跃 Session，阻止停用最后一位活跃 Admin）；新增无邮件服务一次性 Invitation（仅存 SHA-256 哈希、仅创建响应返回一次完整链接、列表永不回显明文令牌、受限流保护的原子激活并自动登录）；舍弃 `dedicated_report_viewer`/`board_display` 与 MOM 外部身份 | `packages/shared/src/users.ts`、`apps/api/src/identity/{users,invitations}.service.ts`、`apps/api/src/identity/{users,invitations}.controller.ts`、`apps/web/src/features/users/`、`apps/web/src/features/auth/AcceptInvitePage.tsx`（commits `11cbe40`、`5ea6ef2`） | 真实 PG 18 集成测试 `m1-users-invitations.spec.ts`（4/4）通过（覆盖并发双用、Clock 过期、停用撤会话、末位 Admin 保护与 403 拒绝审计）；Web `fetch` 边界测试 4/4 通过 | 原创重写，待 M9 统一复核 |
| A09、A10、A12、W13、W14（M1-7） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/{system,audit,platform-logs}/`、`apps/web/src/{admin,platform-logs}/` | 将分散的 7 张日志表合并精简为 `operation_audit_log` 与 `access_log` 两张脱敏审计表；重写 5 项系统设置乐观锁更新（版本冲突返回 `409 CONFLICT`，同事务写前后差异 `Operation Audit`，动态回退语言 hook 与即时策略生效）；提供分页筛选审计查询与受控过期清理（测试环境关闭后台定时器，经 `Clock` 校验保留天数）；舍弃传统导出日志投影、外部菜单、翻译后台与禅道入口 | `packages/shared/src/system.ts`、`apps/api/src/core/http/default-locale.hook.ts`、`apps/api/src/system/{settings,audit}/`、`apps/web/src/features/{settings,audit}/`（commits `5b617a4`、`ee012b7`、`c8ab334`；本批补修 `AuditLogsPage` 同条件点击“查询”不重拉服务端的缺陷） | 真实 PG 18 集成测试 `m1-settings-audit.spec.ts`（4/4）通过；Web `fetch` 边界测试覆盖只读/写权限、乐观锁冲突、审计详情展开与同条件重复查询刷新（2/2） | 原创重写，待 M9 统一复核 |
| X11、W35（M1-8 全栈验收） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/e2e/`、`apps/web/src/test/` | 新增独立 M1 全栈 Playwright 验收套件（隔离非超管 PG 18 容器 + 真实构建 `apps/api/dist/main.js` + `apps/web/dist` 同源反向代理），覆盖一次性 Bootstrap Token 用后失效、错误凭据拒绝与审计、受限 User 与一次性 Invitation、自定义 Role 与 Resource Grant（含撤销与原因核验）、直调 403 拒绝审计、撤权后不登出刷新能力、退出换号清缓存、停用立即阻断访问与续期、中英文 UI/错误切换、系统设置持久化（含页头实例名与策略即时生效）、脱敏审计页检索及真实 API `SIGTERM` 重启恢复；保留既有 `m0-smoke.spec.ts` 不变 | `apps/e2e/tests/helpers/m1-stack.ts`、`apps/e2e/tests/m1-acceptance.spec.ts`、`apps/web/src/features/audit/{AuditLogsPage.tsx,audit-logs.spec.tsx}`（branch `feat-m1-identity-platform`） | **分类验证实测结果（M1 全量，含 code-review 修复后复测）**：<br>1. **纯单测与前端 `fetch` 边界测试（`pnpm check`，无活库）**：`@abi/shared` 8 文件 35/35、`@abi/api` 11 文件 42/42、`@abi/web` 9 文件 31/31（合计 **28 文件 108/108 通过**；含 ESLint、TypeScript typecheck 与三包构建）<br>2. **真实 PostgreSQL 18 集成测试（`pnpm test:integration`，隔离非超管 `postgres:18`）**：**8 文件 26/26 通过**（`database-migrations` 4、`m1-foundation` 4、`m1-bootstrap-auth` 2、`m1-profile-sessions` 3、`m1-authz-roles-nav` 1、`m1-resource-grants` 4、`m1-users-invitations` 4、`m1-settings-audit` 4）<br>3. **真实全栈 Playwright E2E（`m1-acceptance.spec.ts`，非 Mock API）**：**9/9 通过（9.6s）**<br>**未覆盖项说明**：本次 M1 E2E 使用宿主机真实 API/Web 进程（API 以 `NODE_ENV=test` 运行，禁用后台审计保留期定时清理任务以允许连接 `127.0.0.1` PG 18）+ 隔离 Docker PG 18 容器运行，未以完整 Docker Compose 拓扑重复跑 M1 E2E（既有 `m0-smoke.spec.ts` 面向 M0 占位首页未对 M1 路由运行）；真实 LLM（M3+）、四方言外部业务源（M2+）、双架构镜像构建与远端 GitHub Actions CI（M9）均未执行 | 原创重写，待 M9 统一复核 |
| A14、A15、S06（M2-1 / M2-2 / M2-3） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`packages/shared/src/{data-source-contracts,data-source-schema-contracts,database-selection,dialect-capabilities,dialect-default-schema,dialect-type-mappings,sensitive-column-rules,sql-qualified-name}.ts`、`apps/api/src/data-sources/`、`apps/api/src/dialects/` | 重写业务数据源共享契约、敏感列识别规则与双语词条；新增 M2 SQL 迁移（`0003` 四张核心表）；实现 AES-256-GCM + AAD 凭据封装、结构化建连与可注入 `DnsLookup` 安全门禁、方言注册表、词法去噪/三层只读策略/命名参数编译器与外部连接池管理器；落地 PostgreSQL（`pg`）、MySQL（`mysql2/promise`）、SQL Server（`mssql`）适配器与按需动态加载的达梦 DM8 适配器（零顶层静态导入、无 `dmdb` 打包依赖）；舍弃 REST 业务源与 FDW | `packages/shared/src/{data-sources,sensitive-column-rules,i18n}.ts`、`apps/api/src/core/database/migrations/0003_m2_data_sources_baseline.sql`、`apps/api/src/core/database/entities/data-source*.entity.ts`、`apps/api/src/data/{data-source-secret.*,connection-security-guard.service.ts,pool-manager/,dialects/}`（commits `6cf217b`、`52dff89`、`cc4a11b`） | 单测覆盖加密/AAD、DNS 与平台库自连拦截、词法与只读策略、参数编译、池回收与 `dmdb` 缺驱动降级/契约（7/7）；真实三方言容器集成见 M2-8 汇总行；真实 DM8 数据库连接**未验证（缺 `dmdb` 驱动）** | 原创重写；不含受限商业驱动 `dmdb`；待 M9 统一复核 |
| X05（M2-3） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`patches/tedious@20.0.0.patch`、`pnpm-workspace.yaml`、`apps/api/src/data-sources/dialects/mssql/tedious-precision.spec.ts` | 沿用 `tedious@20.0.0` 高精度数值补丁（`patch_hash=6a6ddf153cefeedcdd9af90988b5b238add1f3be8efa009124c42e224545626b`），通过 `BigInt` 格式化 `SMALLMONEY`/`MONEY`/`NUMERIC`/`DECIMAL` 为精确十进制字符串，并在 `pnpm-workspace.yaml` 中锁定 `overrides.tedious: 20.0.0` 与 `patchedDependencies` | `patches/tedious@20.0.0.patch`、`pnpm-workspace.yaml`、`apps/api/src/data/dialects/mssql/tedious-precision.spec.ts`（commit `cc4a11b`） | `tedious-precision.spec.ts`（10/10）与真实 SQL Server 2022 容器集成（`m2-mssql.spec.ts` 7/7）全部通过，38 位 `DECIMAL`/`MONEY` 零浮点精度损失 | 已核对 npm registry 及已安装 `node_modules` 内 `tedious@20.0.0/LICENSE`：**MIT License**（`Copyright (c) 2010-2018 Mike D Pilsbury`） |
| A14、A16、W15（M2-4 / M2-5） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/data-sources/`、`apps/api/src/datasets/`、`apps/web/src/data-sources/` | 实现数据源生命周期 CRUD、`manage`/`use` 严格分离（创建同事务仅授创建者 `manage`、硬删除级联撤权与排空池）、测试连接限流、内嵌 M1 资源授权页签（受 `role.manage` 约束）、原始 Schema Snapshot 同步、显式列级 Approved Scope（默认全拒、敏感列默认跳过、无通配符）与新增/删列漂移检测；舍弃独立数据集产品、版本发布与 REST 调试表单 | `apps/api/src/data/{data-sources.*,data-source-schema.service.ts,data-source-summary.projection.ts,any-permission.guard.ts}`、`apps/web/src/features/data-sources/`（commits `4159296`、`0eda6fe`；M2-8 补修 `DataSourcesPage.handleSaved` 切换视图/重挂载丢失创建/更新成功横幅的缺陷） | PG 18 集成测试 `m2-data-sources.spec.ts`（4/4）、`m2-schema-scope.spec.ts`（1/1）；Web `fetch` 边界测试 `data-sources.spec.tsx`（2/2）与 `data-source-scope.spec.tsx`；M2 全栈 E2E 第 2–3 段通过 | 原创重写，待 M9 统一复核 |
| A17、A18、S07、W15（M2-6） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/playground/`、`apps/api/src/query-gateway/`、`packages/shared/src/{playground-contracts,query-contracts}.ts`、`apps/web/src/data-sources/playground/` | 提取查询并发限流、命名参数绑定、行数截断（`maxRows+1`）、超时、`AbortSignal` 真取消、Fail-Closed 列级静态 Approved Scope 门禁与脱敏 Operation Audit（零结果行、零凭据）；交付单页 CodeMirror 6 `/sql-workbench`；舍弃保存查询/历史收藏/导出（M6）与多标签页 SQL IDE | `apps/api/src/data/{controlled-query.service.ts,controlled-query-concurrency.service.ts,sql-scope-gate.ts}`、`apps/web/src/features/sql-workbench/`（commit `7db5800`） | 单测 `sql-scope-gate.spec.ts`（13/13）等通过；PG 18 集成测试 `m2-controlled-query.spec.ts`（4/4）；Web `fetch` 边界测试 `sql-workbench.spec.tsx`（4/4）；M2 全栈 E2E 第 4–6 段通过 | 原创重写，待 M9 统一复核 |
| A14、X04（M2-7） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`deploy/postgres/`、`deploy/init/`、`scripts/` | 新增内置 PG 18 隔离演示库 `abi_demo` 双角色（`abi_demo_owner`、`abi_demo_ro`，对平台库零权限）初始化脚本与秘密文件生成；实现合成业务数据集与一键启用/重建/移除 Demo Source（默认排除 `customers.{phone,email,address}`，不影响既有账号与真实数据源，创建者仅获 `manage`）；扩展 `with-ephemeral-pg.mjs` 自动注入 `DEMO_DB_*` | `deploy/postgres/02-init-demo-db.sh`、`deploy/init/init-secrets.sh`、`scripts/with-ephemeral-pg.mjs`、`apps/api/src/data/{demo-source.dataset.ts,demo-source.service.ts}`、`apps/web/src/features/data-sources/DemoSourceControls.tsx`（commit `8443453`） | PG 18 集成测试 `m2-demo-source.spec.ts`（2/2）；Web `fetch` 边界测试 `demo-source.spec.tsx`（2/2）；M2 全栈 E2E 第 1–2 段通过 | 原创合成数据，待 M9 统一复核 |
| X14（M2 显式排除） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`configs/reports`、旧样例与演练 | **明确排除、不迁入**：未拷贝原仓任何旧报表模板、原型、客户样本、演练记录或本机数据；M2 演示数据仅使用 `demo-source.dataset.ts` 中代码生成的确定性合成数据 | 无迁入文件 | 代码库无原仓样例与 `configs/reports` 资源 | 排除项，零外部权属风险 |
| X11、W35（M2-8 全栈验收） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/e2e/`、`apps/api/test/` | 新增 M2 非 Mock 全栈 Playwright E2E 验收套件（隔离非超管 PG 18 + `abi_demo` 双角色 + 独立外部业务 PG 18 容器 + 真实构建 API/Web 产物），覆盖 Demo Source 启用与重建隔离、DM8 驱动缺失置灰、外部 PG 建连/测试与零密码回显、同步与敏感列默认跳过、外库 `ADD/DROP COLUMN` 漂移检测、内嵌授权与 `/sql-workbench` 只读/命名参数/拒绝路径/慢查询取消恢复、撤权立即拒绝及 `/settings/audit` 脱敏核验 | `apps/e2e/tests/helpers/{m1-stack.ts,m2-stack.ts}`、`apps/e2e/tests/m2-acceptance.spec.ts`、`package.json`（`test:e2e:m2:docker`）、`apps/web/src/features/data-sources/{DataSourcesPage.tsx,data-sources.spec.tsx}`（branch `feat-m2-t8-e2e-ledger`；并修复 `m1-stack.ts` 反向代理未透传客户端 `abort` 至 API 的缺陷） | **分层验证实测结果（M2 全量，2026-12-31 实测）**：<br>1. **纯单测与前端 `fetch` 边界测试（`pnpm check`，无活库）**：`@abi/shared` 9 文件 **42/42**、`@abi/api` 24 文件 **124/124**、`@abi/web` 13 文件 **41/41**（合计 **46 文件 207/207 通过**；含 ESLint、TypeScript typecheck 与三包构建）<br>2. **真实数据库容器集成测试**：<br>&nbsp;&nbsp;- 隔离非超管 PG 18 平台集成测试（`pnpm test:integration:docker`）：**13 文件 39/39 通过**（M0 `database-migrations` 4；M1 7 文件 22：`m1-foundation` 4、`m1-bootstrap-auth` 2、`m1-profile-sessions` 3、`m1-authz-roles-nav` 1、`m1-resource-grants` 4、`m1-users-invitations` 4、`m1-settings-audit` 4；M2 5 文件 13：`m2-foundation` 2、`m2-data-sources` 4、`m2-schema-scope` 1、`m2-demo-source` 2、`m2-controlled-query` 4）<br>&nbsp;&nbsp;- 真实外部业务方言容器集成测试（`pnpm --filter @abi/api test:dialects`）：**3 文件 22/22 通过**（`m2-postgresql.spec.ts` `postgres:18` **8/8**、`m2-mysql.spec.ts` `mysql:8.4` **7/7**、`m2-mssql.spec.ts` `mcr.microsoft.com/mssql/server:2022-latest` + X05 补丁 **7/7**）<br>3. **达梦 DM8 缺驱动降级实测**：默认无 `dmdb` 环境下平台健康启动、`/data-sources/dialects` 与新建表单如实展示达梦驱动缺失置灰提示且不阻断其他三方言（`dmdb.adapter.spec.ts` 7/7 + M2 E2E 第 2 段实测）；**真实达梦 DM8 数据库连接：未验证（缺 `dmdb` 驱动）**<br>4. **真实全栈 Playwright E2E（非 Mock API，`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指向本机缓存 `chromium_headless_shell-1228`）**：<br>&nbsp;&nbsp;- M1 回归（`pnpm test:e2e:m1:docker` → `m1-acceptance.spec.ts`）：**9/9 通过（9.1s）**<br>&nbsp;&nbsp;- M2 验收（`pnpm test:e2e:m2:docker` → `m2-acceptance.spec.ts`）：**6/6 通过（11.1s）**<br>**未覆盖项说明**：未以完整 Docker Compose 拓扑重复运行 M1/M2 E2E（API 以 `NODE_ENV=test` 连接 `127.0.0.1` 隔离 PG 18 容器运行）；真实 DM8 数据库连接未验证（缺商业 `dmdb` 驱动）；真实 LLM（M3+）、双架构镜像构建与远端 GitHub Actions CI（M9）未执行 | 原创重写，待 M9 统一复核 |
| A19–A27、A50、S08–S09、X06（M3-1 至 M3-18 后端与契约） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/{ai-core,ai-core-composition,ai-agents,ai-d02,ai,ai-capabilities,model-gateway,ai-prompts,ai-skills,report-builder}/`、`apps/api/assets/skills/`、`packages/shared/src/` | 重写统一对话/任务/收据/封闭/取消/SSE 事件/跨供应商确认/重试预算/归档清理与 Pi AI 直连出站（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）；引入独立 `MODEL_SECRET_KEY` 加密凭据、`abi_resource_grant` 角色级模型授权（无 admin 旁路）、单进程 PG 建议锁与崩溃恢复、内置只读技能（SHA-256 校验）；舍弃 `ai`、`@ai-sdk/*`、兼容网关与 `ReportBuilder` 依赖 | `packages/shared/src/models.ts`、`packages/shared/src/conversations.ts`、`packages/shared/src/tasks.ts`、`apps/api/src/agent/`、`apps/api/src/models/`、`apps/api/src/core/database/migrations/`、`skills/` | 单测与确定性 AI 评估通过（见 M3-19 汇总行）；PG 18 全量串行回归中 `16 passed / 11 failed`（具体预存失败见 M3-19）；**真实 OpenAI/Anthropic 外部端点：未验证（缺授权端点）** | 原创重写，不含旧 SDK 与 `ReportBuilder`；待 M9 统一复核 |
| W16–W17、X11、X12、W35（M3-19 全栈验收、CI 与台账） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/web/src/{ai-shared,ai-first}/`、`apps/e2e/`、`.github/workflows/ci.yml` | 交付模型管理、私有对话工作台、安全 Markdown（零脚本执行、阻止外链图片与 `javascript:` 链接）、跨供应商切换确认、收据恢复与封闭、断流补读/轮询回退；新增 `pnpm test:e2e:m3:docker`（构建 API/Web + 隔离 PG 18 + 本地双协议可控模型服务，无外部密钥）并在 CI 中接入 `pnpm test:ai` 与 M3 E2E（保留 M1/M2 回归，无真实模型凭据）；**本单 E2E 发现并修复**：`models-api.ts` 与 `conversations-api.ts` 多处 JSON `POST/PATCH/PUT` 缺失 `Content-Type: application/json` 请求头缺陷；**代码评审收尾修复（`fix-m3-review-findings`）**：补齐 `PiAiStreamHandle` 集成 mock、统一 FK 有序清理函数 `resetPlatformTables`、保留预连接安全错误码、将 `forceFinalizeCancellingTask` 广播移出事务、refresh token 重放后推送 `session_revoked`、`createSafeFetch` 仅放行 Anthropic SDK `?beta=true` 查询串、补齐模型管理写接口审计元数据、消除 `process.env` 直读、复用 `unpackMutationRows` 并增加可选 `usageComplete` | `apps/web/src/features/models/models-api.ts`、`apps/web/src/features/conversations/conversations-api.ts`、`apps/e2e/tests/helpers/m3-stack.ts`、`apps/e2e/tests/m3-acceptance.spec.ts`、`apps/api/test/integration/helpers/reset-m3-tables.ts`、`package.json`、`.github/workflows/ci.yml`、`docs/migration.md`（branch `feat-m3-t19-e2e-ci-ledger` / `fix-m3-review-findings`） | **分层验证实测结果（M3 收尾复测，2026-12-31 实测）**：<br>1. **常规检查（`pnpm check`，无活库/无活模型）**：ESLint 0 error、`typecheck` 通过、三包构建通过；单测 `@abi/shared` 12 文件 **67/67**、`@abi/api` 44 文件 **236/236**、`@abi/web` 19 文件 **71/71**（合计 **75 文件 374/374 通过**）<br>2. **确定性 AI 评估（`pnpm eval:ai`）**：`fake` tier **6/6 passed**；`mock_http` tier `openai_chat_completions` / `anthropic_messages` 均 **passed**（流式/工具/用量/取消全绿）；`real_provider` tier **unverified（未验证（缺授权端点），outboundRequests=0）**<br>3. **真实全栈 Playwright E2E（`pnpm test:e2e:m3:docker`，使用本机缓存 `chromium_headless_shell-1228`，隔离非超管 PG 18 + 构建 API/Web + 本地双协议 Mock 服务）**：**5/5 通过（9.9s）**（未配置模型 `/health` 与引导、双协议供应商登记/探测/模型能力探针/角色授权、无数据源多轮问答 + 技能选择 + SafeMarkdown XSS/外链拦截、跨供应商确认 + 慢流刷新收敛、用户取消保留片段与撤权实时隐藏秘密片段、越权 403/审计脱敏/归档恢复删除/双标签页退出隔离）<br>4. **真实 PG 18 集成测试（`pnpm test:integration:docker`）**：**27 文件 101/101 通过（55.58s）**<br>**工程完成与真实协议验收结论**：<br>- **工程完成**：M3 本地双协议构建、CI、E2E、单测/确定性评估与共享库 PG 18 集成测试门禁已全绿就绪<br>- **真实协议验收**：`openai_chat_completions` = **未验证（缺授权端点）**；`anthropic_messages` = **未验证（缺授权端点）**；达梦 DM8 = **未验证（缺驱动）** | 原创重写，待 M9 统一复核 |
| A14、A17、A18、A21、A24、A29、W15–W17、S06–S09、S11、X06（M4-1 至 M4-9 自然语言数据探索） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/{data-sources,playground,query-gateway,ai-agents,ai-capabilities,exports}/`、`apps/api/assets/skills/`、`apps/web/src/{data-sources,ai-shared,ai-first}/`、`packages/shared/src/` | 重写三档外发策略（`metadata_only` / `controlled_aggregate` / `controlled_detail`）与列级单向收紧脱敏、`export.use` 权限与 `agent_explore` 查询渠道；新建语义目录（表/列/关联/术语与指标口径）、漂移联动、AI 建议草稿生成（零业务行外发）与人工确认、`abi_demo` 已确认示例语义；注册 5 个受控只读探索工具（`list_data_sources` / `inspect_catalog_semantics` / `run_readonly_query` / `request_clarification` / `present_analysis`）与 3 项 X06 只读分析技能（`data-discovery` / `sql-development` / `trend-analysis`）；升级请求指纹至 v2、新增 3 类脱敏 `exploration.*` SSE 事件与 `confirmed_context` 复验剥离；交付 S11 声明式呈现、ECharts 白名单适配器、右侧分析工作区、7 天结果保留期清理，以及带公式注入防护与持久化 5 次/分钟频控的同步 CSV/Markdown 导出；**明确舍弃**：B1 单表结构化 JSON 查询编译器（改为复用 M2 `ControlledQueryService` + `SqlScopeGate`）、旧 `explore-reviewed-scope-registry.ts` / `explore-readiness-evidence.ts` 空登记与旧迁移名依赖、挂起非终态澄清任务、模型原始 ECharts option 与传统异步导出任务/下载票据 | `apps/api/src/core/database/migrations/`（`0019`–`0024`，其中 `0023` 增补 `abi_model_usage.usage_purpose` 区分语义草稿调用，`0024` 增补 `abi_exploration_query_result.egress_modes_applied` 快照列供历史复验识别 `inherit -> masked` 收紧）、`packages/shared/src/{semantics,egress-gate,exploration,exploration-export}.ts`、`apps/api/src/data/{egress-gate*,sql-aggregate-egress.ts,semantic-*,demo-source.semantics.ts}`、`apps/api/src/agent/{exploration-*,tool-runtime.ts,task-fingerprint.ts,agent-prompt.ts,data-retention.service.ts}`、`skills/`、`apps/web/src/features/conversations/{DataSourceScopeSelector,ConfirmedContextBar,ExplorationClarificationCard,ExplorationPresentationCard,ExplorationChart,ExplorationExportButtons,AnalysisWorkspacePanel}.tsx`（commits `d1b5ba5`、`eb6c769`、`6eaa606`、`69b2152`、`3441d93`、`d576fa4`、`1254af8`、`e3db7e4`、`2ee05d9`；集成于 `feat-m4-integration` `f5a04e2`） | 见 M4-10 全量分层验证汇总行 | 原创重写，不含 B1 单表查询编译器、旧空登记表与传统异步导出；待 M9 统一复核 |
| X11、X12、W35（M4-10 确定性评估对账、全栈 E2E、CI 与台账） | `7a490a34caf6b44fd19a038b223b702918ea1db4`：`apps/api/src/models/eval/`、`apps/e2e/`、`.github/workflows/ci.yml` | 新增基于 `buildDemoDataset()` 的独立 `BigInt` 十进制标准答案计算器（月度有效销售额排除 `cancelled` 分币种汇总、按客户拆分追问）与双协议 Outbound Payload Inspector，接入 `pnpm test:ai` 覆盖 16 项双协议探索场景（含三档外发字节级断言、AI 语义建议零行外发、澄清终止与撤权/收紧历史剥离）；交付 `pnpm test:e2e:m4:docker` 非 Mock 全栈 Playwright 验收套件（8 条串行用例覆盖 Spec #39 全部 9 项必复现场景）并接入 CI（保留 M1–M3 回归，全程零外部模型密钥）；**同时修复 3 处集成测试隔离缺陷**：`m4-clarification-sse.spec.ts` 收尾清理 `CREATOR_ROLE_ID` 上临时写入的 `data_source.use`、`m4-exploration-persistence.spec.ts` 收尾恢复 `explorationResult.retentionDays`、`m2-schema-scope.spec.ts` 显式 `ORDER BY occurred_at ASC, id ASC` 读取审计行 | `apps/api/src/models/eval/{demo-oracle.ts,demo-oracle.spec.ts,m4-exploration-eval.ts,ai-eval.types.ts,ai-eval-runner.ts,report-formatter.ts,ai-eval.spec.ts}`、`apps/e2e/tests/helpers/m4-stack.ts`、`apps/e2e/tests/m4-acceptance.spec.ts`、`apps/api/test/integration/{m4-clarification-sse,m4-exploration-persistence,m2-schema-scope}.spec.ts`、`package.json`、`.github/workflows/ci.yml`、`docs/migration.md`（branch `feat-m4-t49-e2e-eval`） | **分层验证实测结果（M4-10 全量，2026-12-31 实测）**：<br>1. **常规检查（`pnpm check`，无活库/无活模型）**：ESLint 0 error（62 warnings，均为既有超长文件/any 提示）、`typecheck` 全包通过、三包构建通过；单测 `@abi/shared` 16 文件 **92/92**、`@abi/api` 51 文件 **288/288**、`@abi/web` 24 文件 **99/99**（合计 **91 文件 479/479 通过**）<br>2. **确定性 AI 评估（`pnpm test:ai`，无外部密钥）**：`fake` tier **6/6 passed**；`mock_http` tier `openai_chat_completions` / `anthropic_messages` 均 **passed**；`mock_http_exploration_oracle` tier **16/16 passed**（8 OpenAI + 8 Anthropic，含 `BigInt` 精确对账与出站 HTTP 载荷逐字节断言）；`real_provider` tier **unverified（未验证（缺授权端点），outboundRequests=0）**<br>3. **真实 PG 18 集成测试（`pnpm test:integration:docker`，隔离非超管 PG 18 + `abi_demo`）**：**35 文件 127/127 通过（81.87s）**<br>4. **真实全栈 Playwright E2E（`pnpm test:e2e:m4:docker`，`chromium_headless_shell-1228`，隔离非超管 PG 18 + `abi_demo` + 构建产物 API/Web + 脚本化双协议 Mock 模型）**：**8/8 通过（10.3s）**（覆盖 Demo 启用与示例语义、月度有效销售额指标卡/表格/ECharts/SQL 披露与 `1,356,265,432.2334` 对账、按客户拆分追问、结构化澄清点选恢复与 `confirmed_context`、三档外发策略载荷断言、AI 语义建议零业务行草稿与确认、无 `sql_workbench.use` 创作者探索、越界敏感列/通配符/截断/执行中撤权/真实 `ALTER TABLE` 漂移、无权与有权 CSV/Markdown 导出/`allow_export=false`/5 次每分钟持久化频控与 `/settings/audit` 脱敏核验）<br>**未验证项说明**：<br>- 真实 OpenAI 外部端点（`openai_chat_completions`）：**未验证（缺授权端点）**<br>- 真实 Anthropic 外部端点（`anthropic_messages`）：**未验证（缺授权端点）**<br>- 达梦 DM8 真库：**未验证（缺驱动）**<br>- 本次会话未重跑 `m1`/`m2`/`m3` E2E 回归（已保留于 `.github/workflows/ci.yml`）；未以完整 Docker Compose 拓扑重复运行 M4 E2E | 原创重写，待 M9 统一复核 |

## 后端　apps/api/src

| 编号 | 源目录 | 文件 | 处置 | 里程碑 | 去向 | 处理范围 | 核对行为 |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| A01 | 根入口 | 3 | 重写 | M0 | 应用入口 | 只装配入选模块，去旧路径中间件、通知预检和旧实例控制入口 | 不载入报表、通知、旧生命周期模块也能启动和优雅退出 |
| A02 | `common` | 18 | 提取 | M0 | core/http | 请求上下文、追踪、错误映射和 PG 列表查询，去平台 DM 分支 | 并发请求身份不串用，错误含 traceId |
| A03 | `config` | 2 | 重写 | M0 | core/config | 区分平台内部连接与用户业务源，移除托管选择、旧 Agent 及企业环境开关 | 无外部平台地址即可启动，缺关键密钥拒绝服务 |
| A04 | `database` | 69 | 重写 | M0 | core/database | 新建 PG 账本、实体清单和迁移入口，复用事务、连接池与互斥，移除加载时对 typeorm-dm 的引用 | 空库初始化、重复启动和迁移失败保护 |
| A05 | `health` | 3 | 提取 | M0 | core/health | 分别报告 API、PG、目录、沙箱及模型就绪情况 | 未配置模型可完成首次设置，PG 失联则未就绪 |
| A06 | `auth` | 1 | 提取 | M1 | identity/auth | JWT 策略连同 users 中的真实会话流程复核，目录本身只有一个 TS 文件 | 伪造或过期令牌被拒绝 |
| A07 | `users` | 31 | 提取 | M1 | identity/users | 登录、刷新、会话、停用、密码策略，去 MOM 和专用账号，补首次管理员与一次性邀请 | 禁用后拒绝刷新，邀请不能重放 |
| A08 | `authorization` | 33 | 重写 | M1、M7 | identity/permissions | 保留服务端统一判定与授权事实，重建角色和页面协作规则，去白名单与报表仓储 | 跨用户读取、撤权与伪造角色各有拒绝测试 |
| A09 | `system` | 24 | 提取 | M1 | system/settings | 安装状态、系统偏好和敏感配置，排除外部菜单与禅道 | 重复初始化不覆盖配置，管理接口不回显密钥 |
| A10 | `audit` | 13 | 提取 | M1 | system/audit | 访问、安全事件和存储。去报表发布事实读取 | 可按操作者和请求追溯，记录无口令 |
| A11 | `logging` | 13 | 提取 | M1 | core/logging | 仅迁移保留流程的错误和查询日志，剥离报表聚合扫描统计 | 超期内容可清理，错误可定位 |
| A12 | `platform-logs` | 23 | 提取 | M1、M6 | system/audit | 操作审计写入口和授权查询。排除依赖报表版本的导出日志投影 | 普通用户读不到管理日志 |
| A13 | `i18n` | 2 | 提取 | M1 | core/http | 保留请求语言与错误渲染，删旧目标词条 | 未翻译消息有稳定错误码 |
| A14 | `data-sources` | 93 | 提取 | M2、M6 | data/sources、drivers | 四方言、连接池、结构快照、凭据和运行时。分离数据集反查、REST 与页面准入，改为可选加载 dmdb | 每种方言验证只读、撤权、取消、截断及连接回收 |
| A15 | `dialects` | 2 | 提取 | M2 | data/drivers | 方言能力与 SQL 命名。由业务驱动登记真实能力 | 前端选项与后端启用状态一致 |
| A16 | `datasets` | 61 | 提取 | M2、M5 | data/query | 仅迁移查询编译、引用解析和跨库检查。排除数据集独立编辑、发布、版本及报表反查 | 页面编译不需要数据集发布或报表版本表 |
| A17 | `playground` | 15 | 提取 | M2、M6 | data/playground | 对象可见性、资格判定、只读执行、历史与收藏。移除 REST 调试，分离探索资格 | 工作台与探索可分别授权，越权表不可见 |
| A18 | `query-gateway` | 27 | 提取 | M2、M4 | data/query | 按实际调用取限流、参数和分页，保留必要的单次执行保证，去旧计划与值来源 | 两条主流程均可在缺少报表执行计划时查询，保留只读与上限 |
| A19 | `ai-core` | 74 | 提取 | M3 | agent/conversations | 受理、收据、幂等、取消、执行认领与中断恢复，去旧目标重放与旧路径回退 | 重复提交只执行一次，迟到取消不影响下一轮 |
| A20 | `ai-core-composition` | 6 | 重写 | M3、M4、M5 | agent/runtime | 装配 Pi、模型、技能、范围与清理职责。解除对报表读取授权和页面仓储的直接依赖 | 三类任务均可在统一会话内启动 |
| A21 | `ai-agents` | 50 | 提取 | M3、M4 | agent/runtime、tools | 复用 Pi 加载、探索工具和范围校验，整合为主 Agent 的动态工具集，去旧执行版本和候选试验 | 无范围拒绝，有权只读，撤权后不再交付结果 |
| A22 | `ai-d02` | 10 | 重写 | M3、M5 | agent/conversations、pages | 保留模型目录、事件、收据、取消与页面轮次行为，去独立报表及目标切换语义 | 按客户端请求编号查收据，跨用户查询被拒 |
| A23 | `ai` | 53 | 提取 | M3、M8 | agent/models、usage | 提取供应商、凭据、用量与脱敏日志，分离页面诊断及旧工作台策略 | 可配置模型并脱敏查询，日志模块可独立加载 |
| A24 | `ai-capabilities` | 13 | 重写 | M3、M4 | agent/runtime | 依据模型、授权、来源范围与实际工具就绪决定可用性，解除开发期问答限制和旧迁移名依赖 | 隐藏、创建、提交三处对不可用目标结论一致 |
| A25 | `model-gateway` | 25 | 重写 | M3、M8 | agent/models | 保留端点策略、外发检查、预算和错误语义，移除 `ai`、`@ai-sdk/*` 与兼容网关，直接接 Pi AI | 流式、工具、结构化、图片、取消和预算均经 Pi 实测 |
| A26 | `ai-prompts` | 12 | 提取 | M3、M5 | agent、pages | 提取公共、探索与页面提示，去报表 SQL 和看板预览引用 | 仅保留的提示词可加载且不引用已删工具 |
| A27 | `ai-skills` | 10 | 提取 | M3、M8 | agent/skills | 版本固定、摘要核对和加载，补个人及公共技能管理与授权 | 错误摘要不能激活，执行可回溯绑定版本 |
| A28 | `ai-native-page` | 89 | 提取 | M5、M6、M7 | pages、data/files | 分开生成、修订、工作区、执行、发布、文件与分享。去禅道和企业菜单，复核视觉修订 | 断线续改、文件恢复、独立发布及撤权均可复现 |
| A29 | `exports` | 21 | 提取 | M4、M6 | data、pages | 沿用限额和频率限制，新增轻量导出，去传统任务与下载票据 | 越权、超限及表格公式注入被拦截 |
| A30 | `navigation` | 3 | 重写 | M1 | identity | 按能力投影固定入口，去旧工作台落点 | 登录落点可用且受权限约束 |
| A31 | `menus` | 8 | 不迁 | — | — | 菜单目录及初始化不迁。功能投影、资源权限分别由 A30、A08 承接 | 无旧菜单初始化前置 |
| A32 | `dictionaries` | 13 | 不迁 | — | — | 枚举进目录，动态选项进页面绑定，系统枚举进契约 | 筛选联动无需字典表 |
| A33 | `rest-api-templates` | 7 | 不迁 | — | — | 排除 REST 模板、请求调试与 API 数据集 | 不带入旧模板与 HTTP 连接入口 |
| A34 | `notifications` | 43 | 暂缓 | — | — | 首版无通知投递和故障监测产品，保留就地错误反馈 | 无需通知表即可启动，连接失败仍提示 |
| A35 | `announcements` | 9 | 暂缓 | — | — | 首版不引入公告后台、轮询或数据表 | 未启用时无后台任务、菜单、未读轮询 |
| A36 | `page-lab` | 17 | 提取 | M8 | pages/compiler、mcp | 仅迁移 MCP 使用的能力描述、静态检查及必要类型，排除实验服务 | 没有 Page Lab 路由也能校验预览 |
| A37 | `translation-workbench` | 3 | 不迁 | — | — | 采用双语资源与缺词检查，去在线翻译工作台 | 默认界面不依赖翻译管理接口 |
| A38 | `config-restore` | 16 | 不迁 | — | — | 旧基线恢复、接管、标准配置回灌 | 新安装无旧种子文件前置 |
| A39 | `config-lifecycle` | 3 | 不迁 | — | — | 旧配置资源清理与恢复保护 | 没有旧配置清理命令 |
| A40 | `maintenance` | 9 | 不迁 | — | — | 配置恢复专用闸门及中间件。迁移互斥由 PG 保留 | 移除闸门读取，迁移并发仍受控 |
| A41 | `lifecycle` | 3 | 不迁 | — | — | 旧实例运维控制端点，容器使用进程信号 | 停止容器正常释放连接，无旧控制路由 |
| A42 | `dashboard` | 5 | 不迁 | — | — | 旧工作台统计依赖报表和看板事实，重新定义首页 | 首页不读取旧资源 |
| A43 | `ai-assets` | 5 | 不迁 | — | — | 旧生成资产清理针对 dataset、report、board，页面文件另行管理 | 清理页面不调用旧资产删除接口 |
| A44 | `ai-generation-skills` | 3 | 不迁 | — | — | 报表与看板专用技能注册，保留独立 ai-skills | 启动不要求报表或看板技能包 |
| A45 | `board-compiler` | 8 | 不迁 | — | — | 看板编译 | 无看板编译入口 |
| A46 | `board-dataset-bindings` | 4 | 不迁 | — | — | 看板数据集绑定 | 无看板绑定表或查询 |
| A47 | `board-plan` | 1 | 不迁 | — | — | 看板计划 | 无看板计划工具 |
| A48 | `boards` | 29 | 不迁 | — | — | 看板草稿、版本、发布、播放、权限 | 无看板 API、实体、授权 |
| A49 | `report-authoring` | 43 | 不迁 | — | — | 报表创作、设计任务和审核 | 无报表编辑任务和状态机 |
| A50 | `report-builder` | 142 | 提取 | M3、M4、M5 | agent、data | 提取收据投影、执行调度、探索装配、错误脱敏和配置行为。整个报表会话实现不迁 | 新代码无 ReportBuilder 依赖，页面刷新不会重复执行 |
| A51 | `report-compiler` | 27 | 不迁 | — | — | 报表编译与诊断 | 共享错误结构不引入编译器 |
| A52 | `report-dataset-bindings` | 6 | 不迁 | — | — | 报表数据绑定 | 查询编译无报表引用反查 |
| A53 | `report-design-sync` | 2 | 不迁 | — | — | 报表设计同步 | 无设计目标端点 |
| A54 | `report-preview` | 5 | 不迁 | — | — | 报表预览会话 | 预览仅走页面沙箱 |
| A55 | `report-publish` | 1 | 不迁 | — | — | 报表发布产物 | 页面版本无报表产物 |
| A56 | `publishing-v2` | 10 | 不迁 | — | — | 报表版本、发布和回滚 | 页面发布不读报表版本表 |
| A57 | `report-viewer` | 1 | 不迁 | — | — | 旧发布查看 | 无查看依赖 |
| A58 | `report-viewer-v2` | 29 | 不迁 | — | — | 已发布报表运行、证据与查询 | 页面查询无需报表运行时 |
| A59 | `reports` | 45 | 不迁 | — | — | 报表、草稿、归属、已发布访问 | 授权初始化不加载报表仓储 |
| A60 | `reports-v2` | 2 | 不迁 | — | — | 报表第二套入口 | 无旧报表路由 |
| A61 | `runtime` | 5 | 不迁 | — | — | 报表运行时导出上下文。页面沙箱在 Web | 页面运行不读报表导出上下文 |
| A62 | `value-sources` | 13 | 不迁 | — | — | 旧报表控件值来源与版本读取，页面筛选另有实现 | 页面筛选独立可用，无旧值来源 API |
| A63 | `testing` | 0 | 提取 | M0、M2、M9 | 测试支撑 | 外部四方言矩阵、资源隔离和假模型。重建 PG 平台夹具 | 活资源缺失报告未执行，无默认 DM 平台依赖 |
| A64 | `page-mcp` | 52 | 提取 | M8 | mcp | 核对客户端身份、范围、工具登记、目录、预览和草稿协议，改调 ABI 业务接口 | 无权或已撤销令牌拒绝，草稿提交不发布 |

## 前端　apps/web/src

| 编号 | 源目录 | 文件 | 处置 | 里程碑 | 去向 | 处理范围 | 核对行为 |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| W01 | 根入口 | 1 | 重写 | M0 | app | 重组入口、主题和 Provider，不依赖旧全局注册 | 最小站点可启动和热更新 |
| W02 | `routes` | 2 | 重写 | M1、M5、M7 | app/router | 按功能登记登录、对话、数据、页面、分享与设置，旧路由不兼容 | 直接输入旧设计、播放、专用账号地址均无资源 |
| W03 | `navigation` | 13 | 重写 | M1、M5 | app/layout | 固定功能入口与授权页面列表，补收藏、最近访问 | 刷新、深链、无权和登出路径均有效 |
| W04 | `auth` | 19 | 提取 | M1 | features/auth | 保留内存令牌、刷新、失效与身份切换清理。去专用账号重定向 | 刷新恢复，换人清理，401 和 403 行为不同 |
| W05 | `authorization` | 2 | 提取 | M1 | features/auth | 仅消费服务端能力投影，去旧权限码 | 投影失效时隐藏受限操作，服务端仍拒绝 |
| W06 | `users` | 8 | 提取 | M1 | features/users | 本地用户、邀请、停用与角色关系。去专用账号 | 不同账号可见范围可核对，刷新后生效 |
| W07 | `api` | 30 | 提取 | M0、M1 | lib/http、各功能 | 保留 HTTP 处理，按功能重建客户端，去旧路径兼容 | 所有请求有对应路由，无旧路径回退 |
| W08 | `components` | 72 | 提取 | M0、M1 | components | 选用通用界面和表格，去旧导航及快捷操作，核对表格悬停样式 | 页面独立渲染，无旧快捷键或菜单 |
| W09 | `features` | 1 | 复用 | M0 | app/providers | 按需迁移 theme 提供者 | 主题切换与重载可用 |
| W10 | `lib` | 24 | 提取 | M1 | lib | 缓存、会话清理、消息提醒与必要的对话框保护 | 403 只清理受限资源，换号不显示旧数据 |
| W11 | `i18n` | 11 | 提取 | M1 | i18n | 按新路由加载词条，去报表看板命名空间依赖 | AI 首屏不请求旧语言包 |
| W12 | `assets` | 1 | 提取 | M1 | Web 资源 | 核对素材权属，替换旧品牌，去看板素材 | 公开构建无原品牌和内部样例 |
| W13 | `admin` | 66 | 提取 | M1、M3、M8 | features/settings | 分批接角色、模型、技能、MCP 与诊断设置。去翻译后台、企业菜单、禅道和旧资产清理 | 角色面板无旧资源，模型设置不要求报表能力 |
| W14 | `platform-logs` | 7 | 提取 | M1、M8 | features/settings | 操作与查询日志，去旧导出日志详情 | 无越权详情和明文密钥 |
| W15 | `data-sources` | 43 | 提取 | M2、M6 | features/data-sources | 接入连接测试、目录、范围和 SQL 工作台，补个人与文件来源管理及外发策略 | 四种 SQL 驱动状态真实，保存后无凭据回填 |
| W16 | `ai-shared` | 11 | 提取 | M3、M4 | features/chat | 提取消息、用量、失败反馈、模型与工具展示 | 无报表任务时可独立展示 |
| W17 | `ai-first` | 135 | 重写 | M3、M4、M5 | features/chat、analysis | 统一对话，分离消息、探索结果与页面工作区，移除 report 模式占位和旧收据路径 | 刷新、取消、迟到响应、切会话正确，无旧通道 |
| W18 | `ai-native-page` | 64 | 提取 | M5、M7、M8 | sandbox、page-editor | 运行时、桥接、预览、编译反馈、发布与分享。去企业入口，保留受控查询 | 伪造消息、越权绑定被拒，图表和分析表可渲染 |
| W19 | `pages` | 14 | 提取 | M5、M7 | features/pages | 列表、查看、编辑、发布、分享和修订，去禅道需求导入 | 生成后打开、续改、刷新、发布和撤权有效 |
| W20 | `analysis` | 1 | 复用 | M5 | sandbox | 页面沙箱仍用 analysis-table-s2-theme，保留实际消费部分 | 移除 reports 后分析表主题正确 |
| W21 | `tabs` | 17 | 不迁 | — | — | 移除应用内标签与快照，保留未保存提示与身份隔离 | 单路由也能防误离开，切账号不继承会话 |
| W22 | `datasets` | 78 | 不迁 | — | — | 去数据集列表、编辑与版本发布，查询定义随页面保存 | 页面生成不依赖数据集管理界面 |
| W23 | `dictionaries` | 10 | 不迁 | — | — | 枚举和联动配置分别归目录和页面 | 筛选不请求旧管理接口 |
| W24 | `rest-api-templates` | 7 | 不迁 | — | — | 排除 REST 模板、选择器和编辑页 | 无空菜单或失效路由 |
| W25 | `notifications` | 11 | 暂缓 | — | — | 首版移除未读数和消息轮询依赖 | 关闭后没有多余轮询 |
| W26 | `announcements` | 6 | 暂缓 | — | — | 随公告服务暂缓 | 登录无公告依赖 |
| W27 | `page-lab` | 7 | 提取 | M8 | features/pages | 仅取远程工作区预览需要的查询及宿主能力，不挂实验路由 | 默认构建不挂开发入口 |
| W28 | `ai-page-poc` | 11 | 不迁 | — | — | 当前为原型样本。迁走测试依赖，保留 scripts 下实际使用的安全头逻辑 | 沙箱测试无旧样本目录依赖 |
| W29 | `boards` | 147 | 不迁 | — | — | 设计、预览、审核、查看、播放、素材 | 无懒加载和静态资源 |
| W30 | `reports` | 199 | 不迁 | — | — | 列表、设计、预览、查看与专用账号入口 | 工作台无报表渲染依赖 |
| W31 | `dashboard` | 18 | 不迁 | — | — | 旧工作台首页和最近报表 | 登录、无权限与浏览器回退不跳旧首页 |
| W32 | `exports` | 1 | 不迁 | — | — | 只排除旧报表导出客户端。新导出在对应功能内实现 | 页面无旧任务链接 |
| W33 | `prototype` | 1 | 不迁 | — | — | 旧行操作演示 | 构建不依赖演示 HTML |
| W34 | `value-sources` | 11 | 不迁 | — | — | 旧控件值来源管理 | 页面筛选不请求旧管理接口 |
| W35 | `test` | 0 | 提取 | M0、M1、M9 | Web 测试 | 复用鉴权、请求、时间与浏览器替身，去旧业务夹具 | 测试启动不依赖报表数据 |
| W36 | `page-mcp` | 3 | 提取 | M8 | features/settings、pages | 远程授权及预览入口，按 ABI 认证与沙箱契约重新接线 | 过期授权不能拉取或预览 |

## 跨端契约　packages/shared/src

| 编号 | 来源或分组 | 文件 | 处置 | 里程碑 | 去向 | 处理范围 | 核对行为 |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| S01 | 基础与错误 | 8 | 重写 | M0 | shared/http | index、api-envelope、error-codes、diagnostic-messages、list-query 等。删报表冲突、看板状态和旧错误结构 | 独立解析成功及失败响应，不牵入旧编译器 |
| S02 | 账号及权限 | 5 | 提取 | M1 | 身份与权限 | user、authorization、login-identity 及本地密码策略。收窄账号类型和资源种类 | 拒绝已删除目标及专用身份 |
| S03 | 系统页面与导航 | 4 | 重写 | M1 | 导航 | 提取授权页面键，去菜单树管理、专用页面与旧落点 | 菜单、直达路由和能力投影对齐 |
| S04 | 平台数据库 | 1 | 复用 | M0 | PG 版本 | postgres-platform-contracts 的主版本解析 | 18 可用，其他主版本报明确信息 |
| S05 | i18n | 88 | 提取 | M1 | 语言资源 | 按保留页面与错误码取词条，生成文件和源目录一起核对 | 无失效键或旧业务包 |
| S06 | 业务连接与方言 | 10 | 提取 | M2、M4 | 数据源与披露 | 方言、库名、业务源版本及 sensitive-column-rules。字段名只能辅助识别，不能代替授权 | 四方言版本、标识符和库名检查独立于平台 PG |
| S07 | 查询与展示参数 | 10 | 提取 | M2、M5 | 查询 | 仅取工作台、探索与页面使用的查询字段、参数及可视化展示契约 | 构建查询与过滤无需旧报表类型 |
| S08 | 会话与工具 | 22 | 重写 | M3 | 会话与工具 | 统一会话、任务、收据和事件，去旧模式、旧工件与专用流程 | 前后端使用同一 Zod 校验，旧模式不回退到 report |
| S09 | 模型与技能 | 10 | 提取 | M3、M8 | 模型、技能 | ai-model、provider、policy、reasoning、prompt、request-log、skill 等去 SDK 特有字段 | 模型配置、用量、脱敏和技能摘要可解析 |
| S10 | 页面与沙箱 | 15 | 提取 | M5、M7 | 页面、沙箱 | ai-native-page、ai-page-poc、ai-page-usage、page-reference、page-quality、page-visual 等。保留仍在用的沙箱协议 | 主站、API 与沙箱协议一致，拒绝超长及错误绑定 |
| S11 | 图表、表格与格式 | 12 | 提取 | M4、M5 | 呈现 | analysis、chart、column、label、summary 等按运行时使用点提取，去旧设计器约束 | 页面图表与分析表不依赖报表编辑器 |
| S12 | 可选集成与管理 | 14 | 提取 | M8 | MCP 所需能力 | 仅抽所需页面检查能力。旧 REST、字典、企业集成与管理契约不迁，通知和公告暂缓 | 共享包无实验性页面入口 |
| S13 | 报表与看板 | 80 | 不迁 | — | — | report、board、published、ai-report、ai-board、login-visible-report 等。按行为重新定义混用的收据和数据源字段 | 无旧业务导出或隐式目标映射 |
| S14 | 旧产品契约 | 7 | 不迁 | — | — | 旧资产清理、Flow、兼容写操作、配置还原、旧首页、草稿及导出任务 | 不因公共包总入口恢复遗留依赖 |
| S15 | MCP 协议 | 7 | 提取 | M8 | MCP | page-mcp 系列七个契约按实际协议裁剪，敏感列规则归 S06 | 客户端与服务端对范围、草稿冲突及拒绝响应一致 |

## 构建、交付与其他来源

| 编号 | 来源或分组 | 处置 | 里程碑 | 去向 | 处理范围 | 核对行为 |
| --- | --- | --- | --- | --- | --- | --- |
| X01 | 工作区与构建 | 重写 | M0 | 工作区 | 重建根脚本、依赖锁和 TypeScript 配置，去旧 prebuild 和脚本依赖 | 干净检出时可独立构建，无原仓相对路径 |
| X02 | packages/design-tokens | 提取 | M0 | Web 主题 | 核对字体和主题归属，移入 Web，不再单独发布设计变量包 | 主题构建与切换正常 |
| X03 | apps/api/prisma、scripts | 重写 | M0 | core/database | 参考 PG 迁移执行器，重建基线、初始化和升级，不导入旧 SQL 历史 | 不载入 DM、旧账本、示例报表和私有种子 |
| X04 | docker-compose.yml、deploy/postgres | 重写 | M0、M9 | Compose | PG 18 独立卷、密钥初始化与降权，独立迁移后开应用，不接受外部平台地址 | 空机单命令与重启均可用，外部平台地址无法生效 |
| X05 | patches/tedious@20.0.0.patch | 提取 | M2、M9 | SQL Server | 按锁文件验证补丁适用性和授权，保留必要的许可声明 | 高精度小数和货币类型无静默精度损失 |
| X06 | apps/api/assets/skills | 提取 | M3、M8 | skills | 选 data-discovery、sql-development、trend-analysis、page-development，核对版本目录和摘要 | 容器可读且删除旧技能后自检成功 |
| X07 | apps/web/vite.sandbox.config.ts、scripts | 提取 | M5 | Web 沙箱 | 迁移真实入口、静态资源和 ai-page-poc-sandbox-headers.mjs 使用的规则，去原型产物 | 主站与沙箱来源隔离，开发和容器头策略一致 |
| X08 | Dockerfile.api、Dockerfile.web | 重写 | M0、M5、M9 | 镜像 | 只复制运行必需产物，处理同版沙箱、中文字体和视觉浏览器。去站点、旧脚本、构建管理员与未授权驱动 | 干净构建后能渲染中文页面，镜像不含未获分发许可的包 |
| X09 | deploy/nginx、deploy/web-* | 提取 | M0、M5、M7 | Web 网关 | Web 合并代理，保留 SSE、独立沙箱与嵌入策略。按实际地址复核 Cookie 与 CSP | 事件增量可见，沙箱不可直接读取主站凭据 |
| X10 | deploy/backup.sh、restore.sh、ops.sh | 重写 | M9 | 运维命令 | PG 与来源、附件、参考文件一致性备份，密钥单独保护。去报表表名检查与常驻调度 | 隔离新卷恢复后可解密测试连接并打开页面 |
| X11 | apps/api/test、apps/e2e | 提取 | M0、M9 | 测试 | 随批次迁入行为测试，重建隔离 PG、四方言、模型与浏览器夹具，区分模拟和实际调用 | 缺环境记未执行，四方言、模型与容器分别有证据 |
| X12 | scripts/verify、scripts/acceptance、.github | 重写 | M0、M9 | 工程与发布 | 轻量质量检查、GitHub 托管隔离 PR、双架构镜像及发布，去内部 Runner 与凭据绑定 | 无用例、漏测和意外引入旧依赖可发现 |
| X13 | apps/site、docs、CONTEXT.md | 重写 | M9 | docs | 新写中英文入门和运维说明，首版不带 Astro 站点、旧 ADR 和词汇表 | 镜像构建不依赖旧词汇表或 ADR |
| X14 | configs/reports、旧样例与演练 | 不迁 | — | — | 排除旧报表模板、原型、客户样本、验收结果、本机数据、历史对话及内部流程文件 | 公开内容只含经过审查的合成示例 |
| X15 | deploy/native、tools/deploy-workbench、ecosystem.config.cjs | 不迁 | — | — | 去原生安装、PM2、外库迁移与旧交付工作台 | 发行包只有一个 Docker 入口，无拓扑选择 |
| X16 | 原 Git 历史与本机状态 | 不迁 | — | — | 只记录来源提交、授权与归属，不搬原 .git、内部远端、密钥和卷 | 两个项目独立运转，目录和发布历史均可单独审查 |
| X17 | tools/page-mcp-cli | 暂缓 | — | 外部客户端 | 独立 CLI 不列为首版交付，可参考其协议行为用例。ABI 只承诺 MCP Server | 标准 MCP 客户端无需旧 CLI 可调用 |
