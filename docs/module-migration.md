# ABI 模块迁移清单

[先读架构审计与批次验收](./architecture-audit.md) · 取证版本 `report-platform@4aca077f7` · 2026-12-31

**128 项建议，尚未执行迁移。** 包括 62 个 API 一级目录、34 个 Web 一级目录、两个源码根入口、14 组共享契约、16 组工程与交付事项。按编号可定位原项目中的处理范围。

| 建议 | 项数 | 实施时的含义 |
| --- | ---: | --- |
| 复用 | 4 | 接口与职责基本合适，核对依赖、授权和测试后迁入 |
| 提取 | 50 | 只带明确点名的能力与测试，目录里其余内容按调用关系另审 |
| 重写 | 22 | 在 ABI 重新划分职责和接口，沿用有价值的行为及负向用例 |
| 暂缓 | 16 | 保留决定权，先在首版主路径中解开依赖。纳入时补验收 |
| 不迁 | 36 | ABI 无此入口或实现，保留在原项目。这里含审计建议，用户已确认的范围见主文 |

**读表方法**

- 编号为追溯标识。数字是主要交付批次，依赖顺序及跨批次子任务见主文。每批先定义所需共享契约，再一起实现 API、Web 和测试。验收列为未来验收条件。
- 规模为该目录按审计口径计入的 TS/TSX 文件数。根入口覆盖直属文件，测试目录的 0 表示被统计规则排除。共享契约组不含测试，按文件主用途唯一归组。
- “旧依赖”是从当前目录指向报表/看板目录集合的跨目录静态引用次数，包含类型引用。集合内目录标作 —。0 仍可能存在共享契约、SQL 或业务语义耦合。末尾附逐文件定位。
- 共享与工程行按能力分组，文件名为定位提示。工程行不计入源码规模。任何“不迁”都只针对 ABI，原项目照常推进。

## 后端 apps/api/src

| 编号 | 源码目录 | 文件 | 旧依赖 | 批次 | 建议 | ABI 去向 | 处理范围 | 验收条件 |
| --- | --- | ---: | ---: | --- | --- | --- | --- | --- |
| A01 | 根入口 | 3 | 10 | 1 | 重写 | API 启动 | main.ts、app.module.ts、cors.ts 仅装配入选模块，去旧 URL 和通知回退预检 | 不载入报表、通知、旧生命周期模块也能启动和优雅退出 |
| A02 | `common` | 18 | 0 | 1 | 提取 | HTTP 基础 | 请求上下文、追踪、错误映射、PG 列表查询。去达梦查询和旧路径别名 | 并发请求身份不串用，错误含 traceId |
| A03 | `config` | 2 | 0 | 1 | 重写 | 部署配置 | 删平台方言、外部地址、旧 Agent 与企业开关。保留独立业务库驱动选择 | 无外部平台地址即可启动，缺关键密钥拒绝服务 |
| A04 | `database` | 69 | 12 | 1 | 重写 | PG 持久化 | 提取事务、连接池、迁移互斥。按入选功能重建实体清单和迁移账本 | 空库初始化、重复启动、回滚、漂移拒绝 |
| A05 | `health` | 3 | 0 | 1 | 提取 | 健康检查 | 检查 API、内部 PG、必要可写目录，单独报告模型状态 | 未配置模型可完成首次设置，PG 失联则未就绪 |
| A06 | `auth` | 1 | 0 | 1 | 提取 | 认证 | JWT 策略连同 users 中的真实会话流程复核，目录本身只有一个 TS 文件 | 伪造或过期令牌被拒绝 |
| A07 | `users` | 31 | 0 | 1 | 提取 | 本地账户 | 登录、刷新、登出、禁用、首次管理员。排除专用展示账号，MOM 另议 | 禁用后拒绝刷新，重启不覆盖管理员 |
| A08 | `authorization` | 33 | 7 | 1 | 重写 | 服务端授权 | 保留统一判定和资源授权，去专用账号、白名单桥接与已发布报表、编辑任务仓储 | 跨用户读取、撤权与伪造角色各有拒绝测试 |
| A09 | `system` | 24 | 0 | 1 | 提取 | 系统设置 | 拆出设置、凭据依赖和初始化。外部菜单、禅道及采集策略单列 | 重复初始化不覆盖配置，管理接口不回显密钥 |
| A10 | `audit` | 13 | 2 | 1 | 提取 | 操作审计 | 访问、安全事件和存储。去报表发布事实读取 | 可按操作者和请求追溯，记录无口令 |
| A11 | `logging` | 13 | 0 | 1 | 提取 | 日志与保留策略 | 仅迁移保留流程的错误和查询日志，剥离报表聚合扫描统计 | 超期内容可清理，错误可定位 |
| A12 | `platform-logs` | 23 | 1 | 1 | 提取 | 审计查询 | 操作审计写入口和授权查询。排除依赖报表版本的导出日志投影 | 普通用户读不到管理日志 |
| A13 | `i18n` | 2 | 0 | 1 | 提取 | 消息 | 保留请求语言与错误渲染，删旧目标词条 | 未翻译消息有稳定错误码 |
| A14 | `data-sources` | 93 | 0 | 2 | 提取 | 业务数据源 | 保留凭据、连接池、结构快照、四种 SQL 驱动和运行时。分离数据集失效与页面策略 | 每种方言验证只读、撤权、取消、截断及连接回收 |
| A15 | `dialects` | 2 | 0 | 2 | 提取 | 业务方言 | 公开实际能力和 SQL 命名，驱动仍由 data-sources 登记 | 前端选项与后端启用状态一致 |
| A16 | `datasets` | 61 | 7 | 2 | 提取 | 查询编译 | 抽查询构建、跨库引用检查与表列解析。独立数据集产品待定 | 页面编译不需要数据集发布或报表版本表 |
| A17 | `playground` | 15 | 0 | 4 | 提取 | 查询权限与可见性 | 提取结构可见性判定和探索授权语义。独立控制台待定 | 关闭控制台后越权表仍不可见 |
| A18 | `query-gateway` | 27 | 2 | 2 | 提取 | 查询执行 | 按真实调用选取参数、限流与分页。报表计划、值来源、专用聚合不随迁 | 两条主流程均可在缺少报表执行计划时查询，保留只读与上限 |
| A19 | `ai-core` | 74 | 0 | 3 | 提取 | AI 会话 | 收据、幂等、取消、租约、执行与恢复。去旧目标和旧 Runner 重放分支 | 重复提交只执行一次，迟到取消不影响下一轮 |
| A20 | `ai-core-composition` | 6 | 3 | 3 | 重写 | 应用装配 | 接入探索授权、页面工作区回收、模型与技能。去报表读取授权提供者 | 仅装配保留目标即可创建会话 |
| A21 | `ai-agents` | 50 | 2 | 4 | 提取 | Pi 与探索 | 第 3 批先抽 pi 加载，第 4 批接探索执行和工具。移除 board 候选、PoC、dummy 生产注册和旧执行版本 | 无范围拒绝，有权只读，撤权后不再交付结果 |
| A22 | `ai-d02` | 10 | 14 | 3 | 重写 | 会话 HTTP | 保留会话、模型目录、事件、取消接口，页面轮次迁去页面模块。去报表控制器依赖 | 按客户端请求编号查收据，跨用户查询被拒 |
| A23 | `ai` | 53 | 1 | 3 | 提取 | 模型与请求日志 | provider、凭据、policy、request-log。去旧部署演练与报表目标开关，分离页面诊断 | 可配置模型并脱敏查询，日志模块可独立加载 |
| A24 | `ai-capabilities` | 13 | 0 | 3 | 重写 | 可用性 | 合并管理开关、已配置模型与各目标就绪判定 | 隐藏、创建、提交三处对不可用目标结论一致 |
| A25 | `model-gateway` | 25 | 0 | 3 | 重写 | Pi AI 出站 | 保留预算、超时、受控端点、脱敏和错误语义，替换 AI SDK 执行、类型与注册表 | 流式、工具、结构化、图片、取消和预算均经 Pi 实测 |
| A26 | `ai-prompts` | 12 | 2 | 3 | 提取 | 提示词 | 仅选探索、页面及必要公共提示，切断目录对看板预览与报表 SQL 的引用 | 仅保留的提示词可加载且不引用已删工具 |
| A27 | `ai-skills` | 10 | 0 | 3 | 提取 | 技能 | 目录、版本固定、摘要核对及选中资产。在线编辑单列待定 | 错误摘要不能激活，执行可回溯绑定版本 |
| A28 | `ai-native-page` | 89 | 2 | 5 | 提取 | 页面 | 按生成、校验、工作区、修订、执行、发布拆开。分享、附件和外部集成单列 | 生成、修改、取消、恢复、发布与重新打开均可用 |
| A29 | `exports` | 21 | 11 | 5 | 提取 | 页面表格导出限制 | 仅提取页面引用的大小和频率限制。传统导出任务与票据不迁 | 保留导出时验权限和超限，若关闭则无下载入口 |
| A30 | `navigation` | 3 | 0 | 1 | 重写 | 导航能力 | 只投影入选资源，去报表首页依赖 | 登录落点可用且受权限约束 |
| A31 | `menus` | 8 | 0 | 待定 | 暂缓 | 动态菜单 | 默认建议固定导航并保留服务端授权，动态目录和页面授权管理按需恢复 | 不迁移时无旧菜单初始化依赖 |
| A32 | `dictionaries` | 13 | 1 | 待定 | 暂缓 | 字典产品 | 确认保留页面是否消费独立字典。排查与编译器、值来源的绑定 | 录入值及格式化样例有明确替代或保留证据 |
| A33 | `rest-api-templates` | 7 | 0 | 待定 | 暂缓 | REST 模板 | 单独评估 HTTP 数据源、模板及保存凭据。四种 SQL 方言不受此项影响 | 启用前验证凭据隔离、出站限制和重定向 |
| A34 | `notifications` | 43 | 1 | 待定 | 暂缓 | 通知与监测 | 源故障监测、消息与投递独立评估，先解开 main 启动预检 | 无需通知表即可启动，连接失败仍提示 |
| A35 | `announcements` | 9 | 0 | 待定 | 暂缓 | 公告 | 与通知模块联动，首批流程无依赖 | 未启用时无后台任务、菜单、未读轮询 |
| A36 | `page-lab` | 17 | 0 | 待定 | 暂缓 | 开发实验室 | 评估 MCP 和页面开发工具是否单独保留 | 默认镜像不暴露实验接口 |
| A37 | `translation-workbench` | 3 | 0 | 待定 | 暂缓 | 翻译管理 | 保留语言资源消费，单独评估在线维护 | 默认界面不依赖翻译管理接口 |
| A38 | `config-restore` | 16 | 1 | 排除 | 不迁 | — | 旧基线恢复、接管、标准配置回灌 | 新安装无旧种子文件前置 |
| A39 | `config-lifecycle` | 3 | 0 | 排除 | 不迁 | — | 旧配置资源清理与恢复保护 | 没有旧配置清理命令 |
| A40 | `maintenance` | 9 | 0 | 排除 | 不迁 | — | 配置恢复专用闸门及中间件。迁移互斥由 PG 保留 | 移除闸门读取，迁移并发仍受控 |
| A41 | `lifecycle` | 3 | 0 | 排除 | 不迁 | — | 旧实例运维控制端点，容器使用进程信号 | 停止容器正常释放连接，无旧控制路由 |
| A42 | `dashboard` | 5 | 4 | 排除 | 不迁 | — | 旧工作台统计依赖报表和看板事实，重新定义首页 | 首页不读取旧资源 |
| A43 | `ai-assets` | 5 | 7 | 排除 | 不迁 | — | 旧生成资产清理针对 dataset、report、board，页面文件另行管理 | 清理页面不调用旧资产删除接口 |
| A44 | `ai-generation-skills` | 3 | 0 | 排除 | 不迁 | — | 报表与看板专用技能注册，保留独立 ai-skills | 启动不要求报表或看板技能包 |
| A45 | `board-compiler` | 8 | — | 排除 | 不迁 | — | 看板编译 | 无看板编译入口 |
| A46 | `board-dataset-bindings` | 4 | — | 排除 | 不迁 | — | 看板数据集绑定 | 无看板绑定表或查询 |
| A47 | `board-plan` | 1 | — | 排除 | 不迁 | — | 看板计划 | 无看板计划工具 |
| A48 | `boards` | 29 | — | 排除 | 不迁 | — | 看板草稿、版本、发布、播放、权限 | 无看板 API、实体、授权 |
| A49 | `report-authoring` | 43 | — | 排除 | 不迁 | — | 报表创作、设计任务和审核 | 无报表编辑任务和状态机 |
| A50 | `report-builder` | 142 | — | 3 | 提取 | 会话、模型、探索 | 仅救出探索装配、调度依赖、请求回执语义、SQL 错误脱敏和模型配置策略。模块整体不迁 | 新代码无 ReportBuilder 依赖，页面刷新不会重复执行 |
| A51 | `report-compiler` | 27 | — | 排除 | 不迁 | — | 报表编译与诊断 | 共享错误结构不引入编译器 |
| A52 | `report-dataset-bindings` | 6 | — | 排除 | 不迁 | — | 报表数据绑定 | 查询编译无报表引用反查 |
| A53 | `report-design-sync` | 2 | — | 排除 | 不迁 | — | 报表设计同步 | 无设计目标端点 |
| A54 | `report-preview` | 5 | — | 排除 | 不迁 | — | 报表预览会话 | 预览仅走页面沙箱 |
| A55 | `report-publish` | 1 | — | 排除 | 不迁 | — | 报表发布产物 | 页面版本无报表产物 |
| A56 | `publishing-v2` | 10 | — | 排除 | 不迁 | — | 报表版本、发布和回滚 | 页面发布不读报表版本表 |
| A57 | `report-viewer` | 1 | — | 排除 | 不迁 | — | 旧发布查看 | 无查看依赖 |
| A58 | `report-viewer-v2` | 29 | — | 排除 | 不迁 | — | 已发布报表运行、证据与查询 | 页面查询无需报表运行时 |
| A59 | `reports` | 45 | — | 排除 | 不迁 | — | 报表、草稿、归属、已发布访问 | 授权初始化不加载报表仓储 |
| A60 | `reports-v2` | 2 | — | 排除 | 不迁 | — | 报表第二套入口 | 无旧报表路由 |
| A61 | `runtime` | 5 | — | 排除 | 不迁 | — | 报表运行时导出上下文。页面沙箱在 Web | 页面运行不读报表导出上下文 |
| A62 | `value-sources` | 13 | 11 | 排除 | 不迁 | — | 旧报表控件值来源与版本读取，页面筛选另有实现 | 页面筛选独立可用，无旧值来源 API |
| A63 | `testing` | 0 | 0 | 6 | 提取 | 测试支撑 | 外部四方言矩阵、资源隔离和假模型。重建 PG 平台夹具 | 活资源缺失报告未执行，无默认 DM 平台依赖 |

## 前端 apps/web/src

| 编号 | 源码目录 | 文件 | 旧依赖 | 批次 | 建议 | ABI 去向 | 处理范围 | 验收条件 |
| --- | --- | ---: | ---: | --- | --- | --- | --- | --- |
| W01 | 根入口 | 1 | 0 | 1 | 重写 | 前端入口 | main.tsx、index.css、vite-env.d.ts 按新路由和主题重组 | 无旧全局注册，首次访问可完成登录 |
| W02 | `routes` | 2 | 16 | 1 | 重写 | 路由 | 白名单建立登录、AI、页面、数据源、必要管理页。分享单列 | 直接输入旧设计、播放、专用账号地址均无资源 |
| W03 | `navigation` | 13 | 0 | 1 | 重写 | 导航 | 精简菜单、路径和面包屑。登录落点根据可用权限确定 | 刷新、深链、无权和登出路径均有效 |
| W04 | `auth` | 19 | 0 | 1 | 提取 | 认证 | 保留内存令牌、刷新、失效与身份切换清理。去专用账号重定向 | 刷新恢复，换人清理，401 和 403 行为不同 |
| W05 | `authorization` | 2 | 0 | 1 | 提取 | 权限展示 | 仅消费服务端能力投影，去旧权限码 | 投影失效时隐藏受限操作，服务端仍拒绝 |
| W06 | `users` | 8 | 0 | 1 | 提取 | 本地账户 | 账号维护、停用与角色关系。去专用账号表单 | 不同账号可见范围可核对，刷新后生效 |
| W07 | `api` | 29 | 0 | 1 | 提取 | HTTP 客户端 | 保留 httpClient 与入选模块客户端。AI 及页面还有各自子目录客户端 | 所有请求有对应路由，无旧路径回退 |
| W08 | `components` | 72 | 0 | 1 | 提取 | 通用界面 | 优先复用实际引用的 UI，重组壳、导航和旧快捷操作 | 页面独立渲染，无旧快捷键或菜单 |
| W09 | `features` | 1 | 0 | 1 | 复用 | 主题 | 按需迁移 theme 提供者 | 主题切换与重载可用 |
| W10 | `lib` | 24 | 0 | 1 | 提取 | Web 基础 | 缓存、错误提示、对话框守卫。核对系统配置和会话清理 | 403 只清理受限资源，换号不显示旧数据 |
| W11 | `i18n` | 11 | 0 | 1 | 提取 | 语言资源 | 按新路由加载词条，去报表看板命名空间依赖 | AI 首屏不请求旧语言包 |
| W12 | `assets` | 1 | 0 | 1 | 提取 | 资源 | 重新核实品牌及登录素材权属，排除 boards。TS 数只计代码 | 公开构建无原品牌和内部样例 |
| W13 | `admin` | 66 | 0 | 1 | 提取 | 管理界面 | 按批次迁入角色、系统设置、模型、技能和日志。去旧目标及客户集成 | 角色面板无旧资源，模型设置不要求报表能力 |
| W14 | `platform-logs` | 7 | 0 | 1 | 提取 | 审计界面 | 操作与查询日志，去旧导出日志详情 | 无越权详情和明文密钥 |
| W15 | `data-sources` | 43 | 0 | 2 | 提取 | 数据源界面 | 连接测试、凭据编辑、结构浏览与页面准入。Playground 另评 | 四种 SQL 驱动状态真实，保存后无凭据回填 |
| W16 | `ai-shared` | 11 | 0 | 3 | 提取 | AI 呈现 | 消息、模型标签、工具反馈、失败文案和页面进度 | 无报表任务时可独立展示 |
| W17 | `ai-first` | 135 | 16 | 3 | 重写 | 工作台 | 保留会话列表、输入、模型、技能等交互，拆出探索与页面视图。收据转 Core | 刷新、取消、迟到响应、切会话正确，无旧通道 |
| W18 | `ai-native-page` | 64 | 0 | 5 | 提取 | 沙箱与预览 | 保留 runtime、桥接、渲染、编译反馈和发布。分离外部需求与企业菜单 | 伪造消息、越权绑定被拒，图表和分析表可渲染 |
| W19 | `pages` | 14 | 0 | 5 | 提取 | 页面管理 | 列表、查看、编辑、修订。拆开分享、样例、禅道导入 | 生成后打开、续改、刷新、发布和撤权有效 |
| W20 | `analysis` | 1 | 0 | 5 | 复用 | 分析表样式 | 页面沙箱仍用 analysis-table-s2-theme，保留实际消费部分 | 移除 reports 后分析表主题正确 |
| W21 | `tabs` | 17 | 0 | 待定 | 暂缓 | 多标签 | 先移出工作台对激活态、未保存提示、身份清理的硬依赖，再决定多标签 | 单路由也能防误离开，切账号不继承会话 |
| W22 | `datasets` | 78 | 0 | 待定 | 暂缓 | 数据集管理 | 独立编辑器、版本和试运行另评，页面编译仍在服务端 | 页面生成不依赖数据集管理界面 |
| W23 | `dictionaries` | 10 | 0 | 待定 | 暂缓 | 字典管理 | 与 API 字典策略一致 | 无缺失值或隐藏的旧请求 |
| W24 | `rest-api-templates` | 7 | 0 | 待定 | 暂缓 | HTTP 模板 | 随 REST 数据源单独决策 | 未启用时不展示不可用表单 |
| W25 | `notifications` | 11 | 0 | 待定 | 暂缓 | 消息 | 去壳层消息轮询依赖后单列 | 关闭后没有多余轮询 |
| W26 | `announcements` | 6 | 0 | 待定 | 暂缓 | 公告 | 随通知决策 | 登录无公告依赖 |
| W27 | `page-lab` | 7 | 0 | 待定 | 暂缓 | 实验工具 | 与正式沙箱区分 | 默认构建不挂开发入口 |
| W28 | `ai-page-poc` | 11 | 0 | 排除 | 不迁 | — | 当前为原型样本。迁走测试依赖，保留 scripts 下实际使用的安全头逻辑 | 沙箱测试无旧样本目录依赖 |
| W29 | `boards` | 147 | — | 排除 | 不迁 | — | 设计、预览、审核、查看、播放、素材 | 无懒加载和静态资源 |
| W30 | `reports` | 199 | — | 排除 | 不迁 | — | 列表、设计、预览、查看与专用账号入口 | 工作台无报表渲染依赖 |
| W31 | `dashboard` | 18 | 1 | 排除 | 不迁 | — | 旧工作台首页和最近报表 | 登录、无权限与浏览器回退不跳旧首页 |
| W32 | `exports` | 1 | 0 | 排除 | 不迁 | — | 报表导出客户端。页面表格导出按页面独立评估 | 页面无旧任务链接 |
| W33 | `prototype` | 1 | 0 | 排除 | 不迁 | — | 旧行操作演示 | 构建不依赖演示 HTML |
| W34 | `value-sources` | 11 | 1 | 排除 | 不迁 | — | 旧控件值来源管理 | 页面筛选不请求旧管理接口 |
| W35 | `test` | 0 | 0 | 6 | 提取 | 测试支撑 | 复用鉴权、请求、时间与浏览器替身，去旧业务夹具 | 测试启动不依赖报表数据 |

## 共享契约 packages/shared/src

| 编号 | 来源或分组 | 文件 | 批次 | 建议 | ABI 去向 | 处理范围 | 验收条件 |
| --- | --- | ---: | --- | --- | --- | --- | --- |
| S01 | 基础与错误 | 8 | 1 | 重写 | HTTP 契约 | index、api-envelope、error-codes、diagnostic-messages、list-query 等。删报表冲突、看板状态和旧错误结构 | 独立解析成功及失败响应，不牵入旧编译器 |
| S02 | 账号及权限 | 5 | 1 | 提取 | 身份契约 | user、authorization、login-identity 及本地密码策略。收窄账号类型和资源种类 | 拒绝已删除目标及专用身份 |
| S03 | 系统页面与导航 | 4 | 1 | 重写 | 导航契约 | page-registry、menu、navigation 等是系统路由登记，去专用页面及旧默认首页 | 菜单、直达路由和能力投影对齐 |
| S04 | 平台数据库 | 1 | 1 | 复用 | PG 版本 | postgres-platform-contracts 的主版本解析 | 18 可用，其他主版本报明确信息 |
| S05 | i18n | 88 | 1 | 提取 | 语言包 | 按保留页面与错误码取词条，生成文件和源目录一起核对 | 无失效键或旧业务包 |
| S06 | 业务连接与方言 | 9 | 2 | 提取 | 数据源契约 | data-source、database-selection、dialect、external-datasource-baseline、sql 系列 | 四方言版本、标识符和库名检查独立于平台 PG |
| S07 | 查询与展示参数 | 10 | 2 | 提取 | 查询契约 | dataset、query、visual-query、playground、聚合等只取页面和探索实际使用字段 | 构建查询与过滤无需旧报表类型 |
| S08 | 会话与工具 | 22 | 3 | 重写 | AI 契约 | ai-first-core、ai-workbench-targets、artifact、event、scenario、operation、tool 等只保留新目标及控制事实 | 前后端使用同一 Zod 校验，旧模式不回退到 report |
| S09 | 模型与技能 | 10 | 3 | 提取 | AI 管理 | ai-model、provider、policy、reasoning、prompt、request-log、skill 等去 SDK 特有字段 | 模型配置、用量、脱敏和技能摘要可解析 |
| S10 | 页面与沙箱 | 15 | 5 | 提取 | 页面契约 | ai-native-page、ai-page-poc、ai-page-usage、page-reference、page-quality、page-visual 等。保留仍在用的沙箱协议 | 主站、API 与沙箱协议一致，拒绝超长及错误绑定 |
| S11 | 图表、表格与格式 | 12 | 5 | 提取 | 页面呈现 | analysis、chart、column、label、summary 等按运行时使用点提取，去旧设计器约束 | 页面图表与分析表不依赖报表编辑器 |
| S12 | 可选集成与管理 | 14 | 待定 | 暂缓 | 按决策拆包 | REST、API 数据集、字典、公告、通知、外部菜单、禅道、Page Lab 等 | 只在能力入选后导出，避免间接带入旧值来源类型 |
| S13 | 报表与看板 | 80 | 排除 | 不迁 | — | report、board、published、ai-report、ai-board、login-visible-report 等。按行为重新定义混用的收据和数据源字段 | 无旧业务导出或隐式目标映射 |
| S14 | 旧产品契约 | 7 | 排除 | 不迁 | — | 旧资产清理、Flow、兼容写操作、配置还原、旧首页、草稿及导出任务 | 不因公共包总入口恢复遗留依赖 |

## 工程、构建与交付

| 编号 | 来源或分组 | 批次 | 建议 | ABI 去向 | 处理范围 | 验收条件 |
| --- | --- | --- | --- | --- | --- | --- |
| X01 | 工作区与构建 | 1 | 重写 | 根配置 | package.json、pnpm-workspace.yaml、锁文件、tsconfig 仅登记 ABI 输入。去 prebuild 与原验证编排耦合 | 干净检出时可独立构建，无原仓相对路径 |
| X02 | packages/design-tokens | 1 | 复用 | 设计变量 | 检查主题和字体归属，只带实际消费变量 | 主题构建与切换正常 |
| X03 | apps/api/prisma、scripts | 1 | 重写 | 迁移 | 以 postgres-core 和 PG 迁移执行器为参考，重建新基线、最小初始化与后续升级入口 | 不载入 DM、旧账本、示例报表和私有种子 |
| X04 | docker-compose.yml、deploy/postgres | 1 | 重写 | 容器启动 | 唯一内置 PG 18，独立卷、初始化密钥、降权、迁移成功后启动 API | 空机单命令与重启均可用，外部平台地址无法生效 |
| X05 | patches/tedious@20.0.0.patch | 2 | 提取 | SQL Server 精度 | 对齐 lock 中的 tedious 版本，复核驱动补丁与授权 | 高精度小数和货币类型无静默精度损失 |
| X06 | apps/api/assets/skills | 3 | 提取 | 内置技能 | 选 data-discovery、sql-development、trend-analysis、page-development，核对版本目录和摘要 | 容器可读且删除旧技能后自检成功 |
| X07 | apps/web/vite.sandbox.config.ts、scripts | 5 | 提取 | 沙箱构建 | 迁移真实入口、静态资源和 ai-page-poc-sandbox-headers.mjs 使用的规则，去原型产物 | 主站与沙箱来源隔离，开发和容器头策略一致 |
| X08 | Dockerfile.api、Dockerfile.web | 6 | 重写 | 镜像 | 去站点、历史文档、整库测试、旧脚本依赖。按选定页面能力处理浏览器与沙箱资源 | 干净构建后能渲染中文页面，镜像不含未获分发许可的包 |
| X09 | deploy/nginx、deploy/web-* | 6 | 提取 | 网关 | 保留主站 API、事件流与隔离沙箱 CSP，核对代理缓存和通配来源 | 事件增量可见，沙箱不可直接读取主站凭据 |
| X10 | deploy/backup.sh、restore.sh、ops.sh | 6 | 重写 | 备份恢复 | 只保留内置 PG、必需密钥及已启用文件卷的一致性备份和恢复 | 隔离新卷恢复后可解密测试连接并打开页面 |
| X11 | apps/api/test、apps/e2e | 6 | 提取 | 验证 | 按每批迁入行为测试，重写 PG 夹具和活资源登记，分开真实服务与模拟 UI | 缺环境记未执行，四方言、模型与容器分别有证据 |
| X12 | scripts/verify、scripts/acceptance、.github | 6 | 重写 | 质量检查 | 按 ABI 重建类型、依赖、权限、沙箱、迁移和发布检查，去原 Runner 与路径假设 | 无用例、漏测和意外引入旧依赖可发现 |
| X13 | apps/site、docs、CONTEXT.md | 待定 | 暂缓 | 文档站 | 新写安装与使用说明，单独决定是否需要 Astro 站点。历史产品文档不带入 | 镜像构建不依赖旧词汇表或 ADR |
| X14 | configs/reports、旧样例与演练 | 排除 | 不迁 | — | 排除旧报表模板、原型、客户样本、验收结果、本机数据、历史对话及内部流程文件 | 公开内容只含经过审查的合成示例 |
| X15 | deploy/native、tools/deploy-workbench、ecosystem.config.cjs | 排除 | 不迁 | — | 去原生安装、PM2、外库迁移与旧交付工作台 | 发行包只有一个 Docker 入口，无拓扑选择 |
| X16 | 原 Git 历史与本机状态 | 排除 | 不迁 | — | 只记录来源提交、授权与归属，不搬原 .git、内部远端、密钥和卷 | 两个项目独立运转，目录和发布历史均可单独审查 |

## 附录　按文件定位跨目录引用

以审计版本为准。路径相对对应的 `apps/api/src` 或 `apps/web/src`。行号取引用字符串所在行，同一文件指向相同目录时合并展示。仅适用于从集合外部进入集合的 135 处引用。优先检查建议提取或重写的行，整块不迁的源文件无需逐项改写。

| 所属 | 引用文件 | 目标目录与源文件行号 |
| --- | --- | --- |
| A01 | `app.module.ts` | `reports` L23 / `report-compiler` L24 / `report-preview` L25 / `publishing-v2` L26 / `report-viewer-v2` L27 / `reports-v2` L28 / `report-design-sync` L47 / `report-builder` L56 / `boards` L66 / `board-dataset-bindings` L67 |
| A04 | `database/orm/platform-orm-entities.ts` | `reports` L9、33、35 / `report-authoring` L18、20、21 / `report-viewer-v2` L23 / `publishing-v2` L34 / `boards` L49 / `report-builder` L67、68、69 |
| A08 | `authorization/authorization-diff.service.ts` | `reports` L48 |
| A08 | `authorization/authorization-management.module.ts` | `reports` L4、5 |
| A08 | `authorization/authorization.module.ts` | `reports` L3、4 |
| A08 | `authorization/authorization.service.ts` | `reports` L45 |
| A08 | `authorization/migration/legacy-admin-migration.ts` | `reports` L27 |
| A10 | `audit/typeorm-publish-log.repository.ts` | `report-authoring` L17 / `reports` L18 |
| A12 | `platform-logs/typeorm-export-log-query.repository.ts` | `publishing-v2` L6 |
| A16 | `datasets/dataset-publish-check.service.ts` | `report-dataset-bindings` L26 |
| A16 | `datasets/persistence/orm-dataset-query.ts` | `publishing-v2` L10 |
| A16 | `datasets/persistence/typeorm-dataset-query.repository.ts` | `publishing-v2` L13 |
| A16 | `datasets/persistence/typeorm-dataset-version.repository.ts` | `publishing-v2` L26 |
| A16 | `datasets/persistence/typeorm-dataset.repository.ts` | `publishing-v2` L24 |
| A16 | `datasets/persistence/typeorm-materialized-facts.store.ts` | `publishing-v2` L6 |
| A16 | `datasets/persistence/typeorm-publish-check.repository.ts` | `publishing-v2` L8 |
| A18 | `query-gateway/chart-aggregation-executor.service.ts` | `report-compiler` L17 |
| A18 | `query-gateway/report-query-plan-execution.service.ts` | `report-compiler` L34 |
| A20 | `ai-core-composition/ai-core-composition.module.ts` | `report-builder` L13、14、15 |
| A21 | `ai-agents/ai-agent-registry.catalog.ts` | `report-builder` L37 |
| A21 | `ai-agents/pi-ai-board-candidate/fixed-harness.ts` | `report-builder` L18 |
| A22 | `ai-d02/ai-artifact-ref.projector.ts` | `report-builder` L33 |
| A22 | `ai-d02/ai-core-error-status.ts` | `report-builder` L43 |
| A22 | `ai-d02/ai-d02.controller.ts` | `report-builder` L119、120、121、131、139、145、146、150 |
| A22 | `ai-d02/ai-d02.dto.ts` | `report-builder` L51、55、70 |
| A22 | `ai-d02/ai-d02.module.ts` | `report-builder` L35 |
| A23 | `ai/policy/ai-workbench-targets-admin.module.ts` | `report-builder` L20 |
| A26 | `ai-prompts/prompt-catalog.ts` | `report-builder` L5、10 |
| A28 | `ai-native-page/ai-native-page-planner.service.ts` | `report-builder` L18 |
| A28 | `ai-native-page/free-page-pipeline.service.ts` | `report-builder` L170 |
| A29 | `exports/export.service.ts` | `report-viewer-v2` L34 / `runtime` L54、62 / `report-compiler` L57 |
| A29 | `exports/exports.module.ts` | `report-preview` L7 / `runtime` L10、14、15 |
| A29 | `exports/typeorm-export-download-ticket.repository.ts` | `publishing-v2` L10 / `reports` L11 / `runtime` L15 |
| A32 | `dictionaries/dictionary-binding-policy.service.ts` | `report-compiler` L3 |
| A34 | `notifications/inbox/notification-security-projection.service.ts` | `reports` L11 |
| A38 | `config-restore/baseline-fingerprint.ts` | `report-compiler` L15 |
| A42 | `dashboard/typeorm-dashboard.repository.ts` | `reports` L6 / `publishing-v2` L7 / `boards` L8、9 |
| A43 | `ai-assets/ai-asset-cleanup.service.ts` | `reports` L28 / `boards` L29 |
| A43 | `ai-assets/ai-assets.module.ts` | `boards` L4 / `reports` L7 |
| A43 | `ai-assets/typeorm-ai-asset-cleanup.repository.ts` | `reports` L13 / `publishing-v2` L14 / `boards` L20 |
| A62 | `value-sources/dictionary-resolution-core.service.ts` | `report-compiler` L21、22、23 |
| A62 | `value-sources/persistence/typeorm-value-source.repository.ts` | `publishing-v2` L17 |
| A62 | `value-sources/report-value-source-resolution.service.ts` | `report-compiler` L17 |
| A62 | `value-sources/value-source-options.service.ts` | `report-compiler` L34 |
| A62 | `value-sources/value-source.module.ts` | `report-compiler` L5 |
| A62 | `value-sources/value-source.service.ts` | `report-compiler` L34、35、36、42 |
| W02 | `routes/router.tsx` | `reports` L39、40、41、42、43、57、58 / `boards` L98、103、108、113、118、123、128、133、138 |
| W17 | `ai-first/AiBoardPrototypePanel.tsx` | `boards` L35、36、41 |
| W17 | `ai-first/AiBoardQuickPreviewPanel.tsx` | `boards` L40、41、42、43、47、52 |
| W17 | `ai-first/AiFirstPage.tsx` | `reports` L94、98 / `boards` L227 |
| W17 | `ai-first/AiReportPrivatePreviewPanel.tsx` | `reports` L7、8 |
| W17 | `ai-first/AiReportPrototypePanel.tsx` | `reports` L13、14 |
| W31 | `dashboard/components/DashboardChart.tsx` | `reports` L2 |
| W34 | `value-sources/ValueSourceTrialResults.tsx` | `reports` L13 |
