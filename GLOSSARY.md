# ABI

ABI（Agentic Business Intelligence）是一个自托管、单组织、AI 原生 BI 平台。本词汇表定义平台内的权威领域概念；所有文档、接口、测试与工单均应使用下列标准术语。

## Identity & Access

**User**:
ABI 实例中的本地登录身份主体，以唯一用户名标识，并具有启用或停用状态。
_Avoid_: Account, Member, Dedicated Account, External Person

**Bootstrap Token**:
实例首次部署时生成的一次性初始化凭据，仅用于创建首位具备 **Admin** **Role** 的 **User**，使用后永久失效。
_Avoid_: Admin Seed, Root Password, Default Credentials

**Invitation**:
由获授权 **User** 签发的一次性注册凭证链接，预先绑定目标 **Role** 与有效期，用于无需邮件服务的团队成员激活。
_Avoid_: Invite Code, Registration Link, Signup Ticket

**Session**:
某一 **User** 通过本地认证建立的服务端可撤销登录状态。正常续期会轮换续期凭证，同一次登录的身份保持不变。
_Avoid_: Login State, Auth Cookie, JWT Session

**Role**:
一组 **Function Permission** 的命名集合，可授予多个 **User**，且可作为 **Resource Grant** 的授权主体。ABI 支持受保护的内置角色（`Admin`、`Creator`、`Viewer`）与自定义角色，不支持角色继承。
_Avoid_: Group, Permission Group, Super Admin

**Function Permission**:
控制某一 **User** 能否执行某类平台功能动作的权限码，由该用户所拥有的全部 **Role** 取并集聚合得出。
_Avoid_: Feature Flag, Menu Permission, Access Code

**Resource Grant**:
授予 **Role** 或 **User** 的资源操作资格，适用的主体和范围由资源类型决定。实际访问须同时满足对应的 **Function Permission** 与 **Resource Grant**，在允许的范围内合并角色和个人授权。
_Avoid_: ACL Entry, Whitelist, Share Rule

**Navigation Capability**:
服务端依据当前 **User** 的 **Function Permission** 投影出的固定导航与操作可见性清单，仅用于界面呈现，不构成鉴权依据。
_Avoid_: Menu Tree, Dynamic Menu, Page Admission

## Data & Query

**Data Source**:
ABI 中登记的外部只读业务数据库来源定义，包含连接目标元信息、独立保管的访问凭据、启停状态与演示源标记。
_Avoid_: Connection, DB Config, External DB

**Approved Scope**:
挂接在某一 **Data Source** 上的显式白名单，精确列出允许查询的数据库对象与列集合；默认拒绝一切未登记或因上游结构变化新增的对象。
_Avoid_: Whitelist, Allowed Tables, Schema Permission

**Schema Snapshot**:
从外部 **Data Source** 同步并缓存在平台内的原始目录元数据快照，用于管理面配置 **Approved Scope** 与识别结构漂移。
_Avoid_: Metadata Cache, Catalog Dump

**Controlled Query**:
在服务端依次通过身份认证、**Function Permission**、**Resource Grant**、**Approved Scope** 与只读、限量、超时及取消约束执行的业务查询。
_Avoid_: Ad-hoc Query, Playground Query, Raw SQL

**Demo Source**:
与平台数据及真实 **Data Source** 严格隔离的可选合成只读 **Data Source**，支持独立启用、重建与移除。
_Avoid_: Seed Data, Mock DB, Test Source

**Egress Policy**:
挂接在 **Data Source** 上的三档模型外发上限（`metadata_only`、`controlled_aggregate`、`controlled_detail`），配合已批准列的单向收紧规则，独立约束哪些查询元数据或数据可以发送给 **Model**。
_Avoid_: Data Policy, Privacy Level, Prompt Filter

**Semantic Catalog**:
挂靠在 **Data Source** 下的表列说明、字段别名、枚举、关联关系、业务术语与指标口径集合；AI 建议以草稿保存，须经获授权人确认后方可在探索中生效。
_Avoid_: Data Dictionary, Metric Engine, Semantic Layer

**Exploration Result**:
受控只读探索查询在服务端有界保存的结果快照及其声明式呈现绑定（指标卡、表格、图表与披露信息）；历史重读、模型上下文引用与导出均实时复核权限与范围。
_Avoid_: Query Cache, Saved Dataset, Report Snapshot

## Pages & Sandbox

**Page**:
独立持久化、具备自身身份与生命周期的 AI 原生交互分析页面，拥有单一所有者与独立的 **Resource Grant** 访问资格。其创建来源 **Conversation** 被删除后，页面本身与修订历史仍完整保留，并可在新会话中续改。
_Avoid_: Report, Board, Saved Dashboard

**Page Workspace**:
承载某一 **Page** 当前可继续编辑的源文件、**Query Binding** 与编译检查状态的草稿工作环境；同一时刻可由一个 **Conversation** 聚焦编辑，并发写入通过草稿版本防覆盖保护。
_Avoid_: Project Repo, Report Designer, Draft Tab

**Page Revision**:
对某一 **Page** 的源码、**Query Binding** 与编译校验结果生成的不可变版本快照；发布只指向已通过检查的修订，恢复历史会前向生成新修订而不抹除既有记录。
_Avoid_: Version Branch, Report Artifact, Overwritable Draft

**Query Binding**:
随 **Page Revision** 一同版本化保存的命名参数化只读查询定义，明确目标 **Data Source**、参数约束与结果上限；运行期仅接受绑定标识与受校验参数，不向浏览器开放任意 SQL 提交。
_Avoid_: Dataset, API Source, Raw SQL Prop

**Sandbox**:
与主站身份及凭据完全隔离的页面运行环境，仅在受限通信协议下渲染已编译页面并代为请求获准的 **Query Binding**；不可用时严格拒绝执行，不得回退到主站上下文。
_Avoid_: Iframe Preview, Main-App Renderer, Eval Runner

**Page Disclosure**:
挂接在 **Data Source** 上、允许其 **Approved Scope** 内获准数据通过已发布 **Page** 向不具备源库直接查询资格的查看者披露的独立源方授权边界，独立于面向模型的 **Egress Policy** 与页面 **Resource Grant**。
_Avoid_: Public Access, Anonymous Share, Bypass Grant

## Conversations & Tasks

**Conversation**:
归属于单个 **User** 的多轮对话，保留相关消息与 **Task** 的上下文。同一用户可以在新的 **Session** 中继续自己的对话。
_Avoid_: Chat Session, Agent Session

**Task**:
ABI 受理一次用户请求后，在一段 **Conversation** 内为完成本轮目标而执行的工作。一次任务可以包含多次 **Model Attempt**，同一对话同时至多有一个活跃任务。
_Avoid_: Model Call, Chat Turn, Agent Run

**Message**:
**Conversation** 中的一条用户输入或助手回答，关联产生它的 **Task**。未完成的回答能否查看取决于任务终止原因和当前用户的访问资格。
_Avoid_: Task Event, Model Output Fragment

**Client Request ID**:
客户端为一次提交选择的标识，在同一 **Conversation** 内指向同一请求。请求获受理后可凭它找回 **Receipt**，尚未受理的请求号一经封闭便不能再使用。
_Avoid_: Task ID, Trace ID

**Receipt**:
一段 **Conversation** 内某次请求已获受理的记录，用于找回对应的 **Task**。收到收据只表示受理成功，任务仍可能失败、取消或中断。
_Avoid_: Task Result, Completion Notice

**Task Event**:
某个 **Task** 执行期间发生的可观察事实，例如受理、工具开始执行或取消完成。
_Avoid_: Message, Operation Audit

**Model Context**:
为完成本轮 **Task** 而允许发送给所选 **Model** 的内容，包括当前问题、适用规则、所选 **Skill** 和获准引用的近期 **Message**。对话中可见的历史可能超出本轮允许引用的范围。
_Avoid_: Conversation History, Long-term Memory

**Clarification**:
当业务口径、来源或关联存在关键歧义时，由当前 **Task** 产出的结构化追问；用户的回答会触发新的 **Task**，并将已确认口径沉淀到 **Conversation** 上下文。
_Avoid_: Prompt Interrupt, Interactive Pause

## Models, Tools & Skills

**Model Provider**:
管理员为一个模型服务接入目标登记的配置，明确服务地址、调用协议与认证方式，供其下的 **Model** 共用。同一厂商可以有多份独立配置。
_Avoid_: Vendor, Model

**Model**:
归属于一个 **Model Provider** 的可选模型，使用权仅按具体模型显式授予 **Role**。每个 **Task** 在受理时选定本轮使用的主模型。
_Avoid_: Provider, Endpoint

**Capability Probe**:
管理员针对 **Model** 的当前配置发起的验证，用于确认该模型在指定 **Model Provider** 上实际支持哪些能力。
_Avoid_: Health Check, Model Declaration

**Model Attempt**:
向指定 **Model** 发起的一次调用尝试。**Task** 内的每次重试都是一次新的尝试，仍计入该任务的预算。
_Avoid_: Task, Conversation Turn

**Tool**:
ABI 可为当前 **Task** 提供的受控操作。模型可以请求调用工具，实际执行仍受当前 **User** 的权限与任务预算约束。
_Avoid_: Skill, Plugin

**Skill**:
为 **Task** 提供方法指导的版本化内容。技能可以指导如何使用 **Tool**，不能授予执行资格。
_Avoid_: Tool, Script

## Audit & Governance

**Execution Budget**:
ABI 为单个 **Task** 或一次 **Capability Probe** 设定的调用次数、输出量和执行时间上限。重试与初次调用共用同一份预算。
_Avoid_: Spending Limit, Usage Record

**Usage Record**:
单次 **Model Attempt** 的用量记录，包含已知的消耗、耗时和结果。仅在所需用量与价格齐备时才能估算本次费用。
_Avoid_: Operation Audit, Invoice

**Operation Audit**:
对平台内管理变更、授权调整、安全敏感操作及越权拒绝事件的结构化不可抵赖记录，严禁包含任何明文凭据或会话令牌。
_Avoid_: Platform Log, Change Log, Activity Feed

**Access Audit**:
对认证成功、登录失败、续期拒绝、退出及会话撤销等身份访问事件的独立记录。
_Avoid_: Login Log, Request Log
