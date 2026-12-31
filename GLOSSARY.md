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
某一 **User** 通过本地认证建立的服务端可撤销登录状态，关联签发给客户端的短期访问凭证与可轮换的续期凭证。
_Avoid_: Login State, Auth Cookie, JWT Session

**Role**:
一组 **Function Permission** 的命名集合，可授予多个 **User**，且可作为 **Resource Grant** 的授权主体。ABI 支持受保护的内置角色（`Admin`、`Creator`、`Viewer`）与自定义角色，不支持角色继承。
_Avoid_: Group, Permission Group, Super Admin

**Function Permission**:
控制某一 **User** 能否执行某类平台功能动作的权限码，由该用户所拥有的全部 **Role** 取并集聚合得出。
_Avoid_: Feature Flag, Menu Permission, Access Code

**Resource Grant**:
针对特定类型资源（单个资源或同类全部资源）授予某 **Role** 或 **User** 的细粒度操作资格；实际访问必须同时满足对应的 **Function Permission** 与 **Resource Grant**（角色与个人授权取并集）。
_Avoid_: ACL Entry, Whitelist, Share Rule

**Navigation Capability**:
服务端依据当前 **User** 的 **Function Permission** 投影出的固定导航与操作可见性清单，仅用于界面呈现，不构成鉴权依据。
_Avoid_: Menu Tree, Dynamic Menu, Page Admission

## Audit & Governance

**Operation Audit**:
对平台内管理变更、授权调整、安全敏感操作及越权拒绝事件的结构化不可抵赖记录，严禁包含任何明文凭据或会话令牌。
_Avoid_: Platform Log, Change Log, Activity Feed

**Access Audit**:
对认证成功、登录失败、续期拒绝、退出及会话撤销等身份访问事件的独立记录。
_Avoid_: Login Log, Request Log
