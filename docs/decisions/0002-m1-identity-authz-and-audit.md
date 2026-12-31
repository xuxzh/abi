# ADR 0002　M1 身份认证、权限模型、ORM 与审计基线

**已采纳 · 2026-12-31 · 适用范围：M1 及后续身份与平台演进**

[词汇表](../../GLOSSARY.md) · [产品](../product.md) · [架构](../architecture.md) · [路线图](../roadmap.md) · [ADR 0001](./0001-product-and-architecture.md)

在 M1（身份与最小平台）设计澄清中，我们针对四个后续变更成本高、且脱离上下文易被误解的底层取舍做出如下决定，作为 `docs/decisions/0001-product-and-architecture.md` 在 M1 的实施细化。

## 1. 单连接池 TypeORM DataSource 与独立 SQL 迁移并存

`PlatformDatabaseService` 仅维护单一 TypeORM `DataSource`（接管 M0 原先独立的 `pg.Pool`，共享 `PLATFORM_DB_URL` 与 `PLATFORM_DB_POOL_MAX`，强制 `synchronize: false`、`migrationsRun: false`），通过 `runInTransaction(fn)` 提供跨表原子事务，并保留参数化 SQL 入口处理复杂权限聚合与审计查询；数据库结构变更仍由 M0 独立 SQL 迁移执行器负责。

**Considered Options**
- 保留独立 `pg.Pool` 并额外创建 TypeORM `DataSource`：会造成双连接池与连接预算分裂，否决。
- 彻底放弃 TypeORM、全部手写 SQL：违背 ADR 0001 Q53，且在 M1–M8 实体增多后重复样板过高，否决。

**Consequences**
- 健康检查与连接池指标复用单一连接池；实体定义必须严格匹配 SQL 迁移，任何表结构变更均需先写版本化 SQL 迁移。

## 2. 基于数据库的 Bootstrap Token 一次性消费锁定

Compose 将应用密钥卷 `abi_secrets_app` 以只读（`:ro`）方式挂载给 `api` 容器，API 无法通过删除磁盘文件使 `bootstrap_admin_token` 失效。因此一次性语义由 PostgreSQL 事务原子保障：`POST /api/v1/setup/bootstrap` 使用 `timingSafeEqual` 比对令牌哈希，在单一事务与数据库互斥/唯一约束内校验实例未初始化、创建首位 `admin` 用户并写入 `abi_instance_meta.bootstrapped_at`，之后该接口永久返回 `409 CONFLICT`。令牌绝不写入日志、错误或响应。

**Considered Options**
- 将密钥卷改为读写挂载并在使用后删除文件：破坏容器最小权限原则，且存在写文件与写库之间的崩溃窗口，否决。
- 通过环境变量预设明文初始管理员密码：易在重启或配置泄露中长期暴露，且不具备一次性语义，否决。

**Consequences**
- 重启容器时 `init-secrets.sh` 保留已有密钥文件，数据库状态确保不会重复引导或覆盖已有管理员。

## 3. 短效内存 Access JWT + 轮换式 HttpOnly Refresh Token + 逐请求会话校验

登录与刷新签发短效 HS256 Access Token（默认 15 分钟，仅存浏览器内存，经 `Authorization: Bearer` 携带）和不透明随机 Refresh Token（默认 7 天，存于 `HttpOnly; SameSite=Lax; Path=/api/v1/auth` Cookie，库内仅存 SHA-256 哈希）。每次刷新必须轮换 Refresh Token，检测到已轮换令牌重放时立即吊销整个会话家族；每次受保护 API 请求均在内置 PG 中按 `sid` 主键校验会话未撤销且用户处于 `active` 状态。密码哈希采用 Node 内置 `crypto.scrypt`（零原生 C++ 依赖）。

**Considered Options**
- 沿用 `report-platform` 将 8 小时 JWT 直接放入 Cookie 并在 `/auth/session` 原样回显的做法：缺少刷新轮换与重放检测，且长效令牌暴露面过大，否决。
- 纯无状态 JWT 校验（不查库）：账号停用、重置密码或撤权在令牌到期前存在宽限窗口，无法满足 M1 立即拒绝的验收约束，否决。

**Consequences**
- 停用账号、改密、重置密码、主动注销会话在同事务生效，零宽限窗口；前端通过单飞（single-flight）刷新拦截 401、遇 403 仅刷新能力投影不登出，退出或换号强制清空 Query 缓存并递增 `sessionGeneration`。

## 4. 无业务超级旁路的不可变内置角色与两表精简审计

- **授权模型**：提供三个受保护且权限集不可变的内置角色（`admin`、`creator`、`viewer`）与可自由配置的自定义角色，不设角色继承。**`admin` 不具备绕过业务数据范围、诊断内容、导出或对外分享的超级旁路**（仅由防锁死守卫禁止停用或降权最后一位活跃管理员）。权限校验统一为 `Function Permission ∩ (Role Resource Grant ∪ User Resource Grant)`；M1 即落地完整的 `resource_grant` 表与判定引擎（首期注册 `data_source`、`page` 两种资源类型），供 M2/M5 直接接入。
- **审计模型**：将 `report-platform` 分散的 3 个模块、7 张日志表合并精简为 `system/audit` 下的两张表：`operation_audit_log`（关键管理变更与授权变更在同事务写入，403 越权拒绝由全局过滤器 best-effort 写入，全部写入前递归脱敏凭据与令牌）与 `access_log`（认证与会话访问事件）；应用运行错误走 `core/logging` 脱敏结构化 stdout，M1 不建空的查询/导出日志表。

**Considered Options**
- 沿用 `report-platform` 的 `super_admin` 无条件放行与可编辑内置角色：与 `docs/product.md` 明确要求的「管理员亦需另行判定业务数据与诊断策略」冲突，且容易误改内置角色导致语义漂移或锁死，否决。
- 在 M1 预先搬入全部 7 张平台日志表：引入无消费者的空表与多表重复镜像，否决。

**Consequences**
- 需要超出内置角色默认范围的能力（如后续里程碑的诊断、导出、数据源使用）时，通过创建自定义角色并利用多角色并集显式授予；审计查询、脱敏与保留期清理拥有单一权威模型。
