import { z } from 'zod';
import type { ApiErrorCode } from './http.js';

export const SUPPORTED_LOCALES = ['zh-CN', 'en'] as const;
export const DEFAULT_LOCALE = 'zh-CN' as const;

export const LocaleSchema = z.enum(SUPPORTED_LOCALES);
export type Locale = z.infer<typeof LocaleSchema>;

export function normalizeLocale(input: string | null | undefined): Locale | null {
  if (!input) return null;
  const normalized = input.trim().replaceAll('_', '-').toLowerCase();
  if (!normalized) return null;
  if (normalized === 'zh' || normalized.startsWith('zh-')) {
    return 'zh-CN';
  }
  if (normalized === 'en' || normalized.startsWith('en-')) {
    return 'en';
  }
  return null;
}

export function parseAcceptLanguage(header: string | null | undefined): Locale | null {
  if (!header) return null;

  const candidates: Array<{ locale: Locale; q: number; index: number }> = [];
  const parts = header.split(',');

  for (let index = 0; index < parts.length; index++) {
    const rawPart = parts[index]?.trim();
    if (!rawPart) continue;

    const segments = rawPart.split(';').map((s) => s.trim());
    const tag = segments[0];
    if (!tag || tag === '*') continue;

    const locale = normalizeLocale(tag);
    if (!locale) continue;

    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i];
      if (!param) continue;
      const match = /^q\s*=\s*([01](?:\.\d{0,3})?)$/i.exec(param);
      if (match?.[1]) {
        const parsed = Number.parseFloat(match[1]);
        if (!Number.isNaN(parsed)) {
          q = parsed;
        }
      }
    }

    if (q > 0) {
      candidates.push({ locale, q, index });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.index - b.index));
  return candidates[0]?.locale ?? null;
}

export interface ResolveLocaleOptions {
  readonly userLocale?: string | null;
  readonly acceptLanguage?: string | null;
  readonly instanceDefaultLocale?: string | null;
}

export function resolveLocale(options: ResolveLocaleOptions): Locale {
  return (
    normalizeLocale(options.userLocale) ??
    parseAcceptLanguage(options.acceptLanguage) ??
    normalizeLocale(options.instanceDefaultLocale) ??
    DEFAULT_LOCALE
  );
}

export const SHARED_MESSAGES: Record<Locale, Record<string, string>> = {
  'zh-CN': {
    'error.INTERNAL_ERROR': '服务器内部错误',
    'error.VALIDATION_ERROR': '请求参数校验失败',
    'error.NOT_FOUND': '请求的资源不存在',
    'error.UNAUTHORIZED': '未认证或登录会话已失效',
    'error.FORBIDDEN': '没有权限执行该操作',
    'error.CONFLICT': '资源状态冲突',
    'error.TASK_ALREADY_ACTIVE': '当前对话仍有活跃任务，请等待结束或先取消后再发送',
    'error.RATE_LIMITED': '请求过于频繁，请稍后重试',
    'error.EXPORT_LIMIT_EXCEEDED': '导出内容超出当前上限，请缩小筛选范围后重试',
    'error.DATABASE_UNAVAILABLE': '平台数据库暂不可用',
    'error.SERVICE_UNAVAILABLE': '服务暂不可用',
    'health.status.ok': '就绪',
    'health.status.failed': '异常',
    'health.status.not_configured': '未配置',
    'health.status.placeholder': '占位（M5 启用）',
    'user.status.active': '已启用',
    'user.status.disabled': '已停用',
    'invitation.status.pending': '待使用',
    'invitation.status.used': '已使用',
    'invitation.status.revoked': '已撤销',
    'invitation.status.expired': '已过期',
    'audit.outcome.allowed': '允许',
    'audit.outcome.denied': '拒绝',
    'audit.outcome.failed': '失败',
    'role.builtin.admin': '管理员',
    'role.builtin.creator': '创作者',
    'role.builtin.viewer': '查看者',
    'resourceKind.data_source': '数据源',
    'resourceKind.page': '页面',
    'resourceKind.model': '模型',
    'resourceAction.use': '使用',
    'resourceAction.manage': '管理',
    'resourceAction.view': '查看',
    'resourceAction.edit': '编辑',
    'resourceAction.publish': '发布',
    'resourceAction.delete': '删除',
    'auth.invalidCredentials': '用户名或密码错误',
    'auth.accountDisabled': '用户已被停用，请联系管理员',
    'auth.invalidBootstrapToken': '初始化令牌无效',
    'auth.alreadyBootstrapped': '实例已完成初始化',
    'auth.bootstrapNotConfigured': '实例未配置初始化令牌',
    'auth.invalidRefreshToken': '刷新凭证无效或已过期',
    'auth.refreshTokenReused': '检测到异常令牌重放，当前会话家族已失效，请重新登录',
    'auth.sessionRevoked': '登录会话已被撤销，请重新登录',
    'auth.rateLimited': '尝试次数过多，请稍后重试',
    'auth.passwordPolicyViolation': '密码不符合当前安全策略要求',
    'auth.invalidCurrentPassword': '当前密码不正确',
    'auth.sessionNotFound': '登录会话不存在或已失效',
    'passwordPolicy.tooShort': '密码长度不能少于 {{minLength}} 位',
    'passwordPolicy.charClasses':
      '密码至少需包含 {{requireCharClasses}} 类字符（大写、小写、数字、符号）',
    'passwordPolicy.containsUsername': '密码不能包含用户名',
    'authz.builtinRoleImmutable': '内置角色受保护，其权限与基础信息不可修改',
    'authz.builtinRoleCannotDelete': '内置角色受保护，不可删除',
    'authz.lastActiveAdmin': '不能移除或停用最后一位活跃管理员',
    'authz.roleCodeExists': '角色编码已存在',
    'authz.roleNotFound': '角色不存在',
    'authz.userNotFound': '指定的用户不存在',
    'authz.resourceGrantExists': '已存在相同的有效资源授权',
    'authz.resourceGrantNotFound': '资源授权记录不存在',
    'authz.resourceGrantAlreadyRevoked': '该资源授权已被撤销',
    'authz.modelGrantRoleOnly': '模型资源授权仅允许授予角色',
    'authz.modelGrantConcreteIdRequired': '模型资源授权必须指定具体的模型 ID',
    'authz.modelGrantActionInvalid': '模型资源授权仅允许 use 动作',
    'users.usernameExists': '用户名已存在（不区分大小写）',
    'users.invalidRoles': '指定的角色不存在或无效',
    'invitation.notFound': '邀请链接不存在',
    'invitation.used': '该邀请链接已被使用',
    'invitation.revoked': '该邀请链接已被撤销',
    'invitation.expired': '该邀请链接已过期',
    'invitation.noValidRoles': '该邀请关联的角色已失效，无法完成激活',
    'permission.user.manage.label': '用户管理',
    'permission.user.manage.description': '创建、编辑、停启本地用户，重置密码并管理邀请链接',
    'permission.role.manage.label': '角色与授权管理',
    'permission.role.manage.description': '查看内置角色，管理自定义角色、角色成员与资源授权',
    'permission.system.settings.read.label': '查看系统设置',
    'permission.system.settings.read.description': '查看实例配置、密码策略、会话与审计保留设置',
    'permission.system.settings.write.label': '修改系统设置',
    'permission.system.settings.write.description': '更新实例名称、默认语言、密码策略与保留期等配置',
    'permission.audit.read.label': '查看审计日志',
    'permission.audit.read.description': '检索操作审计与身份访问审计记录',
    'permission.chat.use.label': '使用对话工作台',
    'permission.chat.use.description': '发起 AI 问数对话并查看最近对话历史',
    'permission.page.view.label': '查看页面',
    'permission.page.view.description': '浏览获授权的分析页面与已发布视图',
    'permission.page.create.label': '创建页面',
    'permission.page.create.description': '在工作台中生成并编辑分析页面',
    'permission.page.publish.label': '发布页面',
    'permission.page.publish.description': '将草稿页面发布供团队成员访问',
    'permission.data_source.use.label': '使用数据源',
    'permission.data_source.use.description': '查看并查询获授权的只读业务数据源',
    'permission.data_source.manage.label': '管理数据源',
    'permission.data_source.manage.description': '配置只读业务数据源连接与审核范围',
    'permission.sql_workbench.use.label': '使用 SQL 工作台',
    'permission.sql_workbench.use.description': '在受控只读 SQL 工作台中编写并执行查询',
    'permission.model.manage.label': '管理模型供应商',
    'permission.model.manage.description': '配置大语言模型供应商与调用策略',
    'permission.export.use.label': '导出探索结果',
    'permission.export.use.description': '按权同步导出数据探索结果为 CSV 或 Markdown',
    'system.settingVersionConflict': '系统设置已被其他会话修改，请刷新最新配置后重试',
    'system.settingNotFound': '系统设置项不存在',
    'system.duplicateSettingKey': '单次更新中存在重复的系统设置项',
    'system.invalidTimeRange': '开始时间不能晚于结束时间',
    'dialect.postgresql': 'PostgreSQL',
    'dialect.mysql': 'MySQL',
    'dialect.mssql': 'SQL Server',
    'dialect.dmdb': '达梦 DM8',
    'dialect.reason.DRIVER_NOT_INSTALLED': '未安装对应的数据库驱动',
    'dialect.reason.DRIVER_LOAD_FAILED': '数据库驱动加载失败',
    'dialect.reason.DISABLED_BY_CONFIG': '当前实例配置已禁用该方言',
    'dataSource.notFound': '数据源不存在',
    'dataSource.disabled': '数据源已停用',
    'dataSource.driverUnavailable': '目标数据库方言驱动不可用',
    'dataSource.hostBlocked': '目标主机地址受安全策略阻断',
    'dataSource.selfConnectBlocked': '禁止直连 ABI 平台数据库自身',
    'dataSource.loopbackBlocked': '生产环境禁止连接本机回环地址',
    'dataSource.invalidConnectionConfig': '连接配置不合法或包含禁止字段',
    'dataSource.reenterPasswordOnTargetChange':
      '修改主机、端口、用户名或关闭 TLS 时，请重新输入数据库密码后再测试连接',
    'dataSource.secretDecryptionFailed': '数据源凭据解密失败',
    'dataSource.connectionFailed': '连接业务数据库失败',
    'dataSource.tlsFailed': 'TLS 证书校验或握手失败',
    'dataSource.authFailed': '业务数据库认证失败',
    'dataSource.timeout': '连接或查询超时',
    'dataSource.databaseNotFound': '目标数据库不存在',
    'dataSource.rateLimited': '测试连接过于频繁，请稍后重试',
    'dataSource.permissionDenied': '没有权限访问该数据源',
    'dataSource.invalidApprovedColumn': '审核范围包含无效、通配符或当前快照中不存在的列',
    'dataSource.demoNotConfigured': '当前实例未配置隔离演示库凭据',
    'dataSource.egressPolicyRelaxForbidden': '列级外发配置只能收紧不能放宽数据源主策略上限',
    'dataSource.invalidEgressConfig': '列级外发模式与脱敏规则组合无效',
    'controlledQuery.readOnlyViolation': '受控查询仅允许只读 SELECT 语句',
    'controlledQuery.scopeViolation': '查询引用了未在审核范围内的表或列',
    'controlledQuery.wildcardForbidden': '禁止使用 SELECT * 或 alias.*，请显式列出字段',
    'controlledQuery.ambiguousColumn': '存在无法静态归属的列名，请为字段添加表别名',
    'controlledQuery.driftedColumn': '查询引用了已漂移或缺失的字段',
    'controlledQuery.unanalyzableSql': 'SQL 语法或结构无法完成静态范围校验，已按安全策略拒绝',
    'controlledQuery.invalidParam': '命名参数缺失、未声明或类型非法',
    'controlledQuery.timeout': '查询执行超时',
    'controlledQuery.cancelled': '查询已取消',
    'controlledQuery.concurrencyLimited': '当前并发查询已达上限，请稍后重试',
    'controlledQuery.failed': '受控查询执行失败',
    'conversation.notFound': '对话不存在或无权访问',
    'conversation.activeTaskExists': '当前对话仍有活跃任务，请等待结束或先取消后再归档或删除',
    'task.notFound': '任务或收据不存在',
    'task.alreadyActive': '当前对话仍有活跃任务，请等待结束或先取消后再发送',
    'task.requestFingerprintMismatch': '同一请求号对应的请求内容不一致，拒绝覆盖提交',
    'task.requestSealed': '该请求号已被封闭，拒绝迟到的同号提交',
    'task.conversationArchived': '对话已归档，恢复后才可继续发送',
    'task.modelUnavailable': '所选模型不存在、已停用或当前账号无使用授权',
    'task.modelReconfirmationRequired': '原对话模型已不可用，请重新确认要使用的模型',
    'task.crossProviderConfirmationRequired': '切换模型供应商配置、端点或协议前，请先确认是否携带历史或仅发送本轮',
    'task.recipientChanged': '确认后模型接收方配置已变更，已拒绝本次提交，请重新确认',
    'task.modelSelectionRequired': '请先选择要使用的可用模型',
    'task.relatedTaskRequired': '重新生成或继续任务必须关联原任务',
    'task.relatedTaskUnexpected': '普通发送任务不应携带关联原任务编号',
    'task.relatedTaskNotFound': '关联的原任务不存在或无权访问',
    'task.relatedTaskCrossConversation': '禁止跨对话引用其他对话的任务',
    'task.relatedTaskNotTerminal': '原任务尚未结束，不能基于该任务重新生成或继续',
    'task.relatedTaskNotContinuable': '仅未完成的非安全终止任务支持继续生成',
    'task.continueForbiddenSecurity': '安全原因终止的任务禁止继续或重新提供其未完成内容',
    'task.relatedUserMessageMissing': '关联的原任务缺少可用的用户问题',
    'task.userConcurrencyLimited': '当前用户的活跃任务已达上限（2 个），请稍后重试',
    'task.globalConcurrencyLimited': '当前实例的活跃任务已达上限（8 个），请稍后重试',
    'task.rateLimited': '新任务受理过于频繁（每分钟上限 20 次），请稍后重试',
    'task.invalidTransition': '非法的任务状态转换',
    'task.skillUnavailable': '所选技能不存在或当前不可用',
    'task.skillIntegrityFailed': '所选技能完整性校验失败，已拒绝加载',
    'modelProvider.notFound': '模型供应商不存在',
    'modelProvider.archived': '已归档的模型供应商不可修改',
    'modelProvider.invalidBaseUrl': '模型供应商基础地址不合法或包含禁止字段',
    'modelProvider.publicHttpBlocked': '禁止使用公网 HTTP，请改用 HTTPS',
    'modelProvider.privateHttpConfirmationRequired':
      '私网 HTTP 存在明文传输风险，必须显式确认风险后才可保存或测试',
    'modelProvider.hostBlocked': '目标地址受出站安全策略阻断',
    'modelProvider.loopbackBlocked': '生产环境禁止连接本机回环地址',
    'modelProvider.redirectBlocked': '安全策略禁止模型出站请求发生 HTTP 重定向',
    'modelProvider.reenterCredentialsOnTargetChange':
      '修改协议、主机、端口或基础路径后，必须重新提供凭据或显式选择无认证',
    'modelProvider.invalidExtraHeaders': '附加请求头数量、名称或长度不合法，或包含受控字段',
    'modelProvider.secretKeyNotConfigured': '实例未配置 MODEL_SECRET_KEY，无法保存或读取模型凭据',
    'modelProvider.secretDecryptionFailed': '模型凭据解密失败',
    'modelProvider.connectionFailed': '连接模型供应商失败',
    'modelProvider.tlsFailed': '模型供应商 TLS 证书校验或握手失败',
    'modelProvider.timeout': '连接模型供应商超时',
    'model.notFound': '模型不存在',
    'model.archived': '已归档的模型不可修改',
    'model.providerArchived': '所属模型供应商已归档，不可恢复或新增模型',
    'model.invalidOutputLimit': '最大输出 Token 不能超过上下文窗口',
    'model.notChatReady': '模型尚未通过必要的文本与流式能力探测，不可用于问答',
    'model.probeRateLimited': '能力探测过于频繁（每分钟上限 5 次），请稍后重试',
    'model.probeConcurrencyLimited': '当前全局能力探测并发已达上限（2 次），请稍后重试',
    'model.probeConfigChanged': '探测期间模型或供应商配置已变更，旧结果未应用',
    'model.probeTimeout': '能力探测超过 30 秒整体时限',
    'model.probeBudgetExceeded': '能力探测已达到单次调用上限（3 次）',
    'model.probeProviderDisabled': '供应商已停用，无法执行能力探测',
    'model.probeModelDisabled': '模型已停用，无法执行能力探测',
    'semanticSuggestion.modelAccessDenied': '无权使用所选模型生成语义建议',
    'semanticSuggestion.modelUnavailable': '所选模型或供应商未启用，或尚未通过基础能力探测',
    'semanticSuggestion.noApprovedScope': '当前数据源暂无已批准的表列元数据，无法生成语义建议',
    'semanticSuggestion.rateLimited': 'AI 语义建议生成过于频繁（每分钟上限 5 次），请稍后重试',
    'semanticSuggestion.concurrencyLimited': '当前全局 AI 语义建议任务并发已达上限（2 次），请稍后重试',
    'semanticSuggestion.timeout': 'AI 语义建议生成超时（上限 60 秒）',
    'semanticSuggestion.invalidModelOutput': '模型返回的语义建议格式未通过结构化校验',
    'semanticSuggestion.upstreamFailed': '调用模型生成语义建议失败，请稍后重试',
    'semanticCatalog.entryNotFound': '语义条目不存在',
    'semanticCatalog.duplicateRelation': '相同起止列的关联关系已存在',
    'semanticCatalog.duplicateTermCode': '相同编码的术语或指标已存在',
    'exploration.export.permissionDenied': '没有权限导出该探索结果',
    'exploration.export.dataSourceExportDisabled': '该数据源已关闭导出功能',
    'exploration.export.dataSourceInactive': '关联数据源已停用，禁止导出',
    'exploration.export.scopeDrifted': '关联表结构已漂移，禁止导出',
    'exploration.export.unapprovedColumn': '结果包含未在 Approved Scope 内的列，禁止导出',
    'exploration.export.expired': '该探索结果已过期或行数据已被清理，无法导出',
    'exploration.export.notFound': '未找到可导出的探索结果或呈现记录',
    'exploration.export.rowLimitExceeded': '导出行数超出上限，请缩小时间范围或添加筛选条件后重试',
    'exploration.export.byteLimitExceeded': '导出文件体积超出上限，请减少列数或缩小范围后重试',
    'exploration.export.rateLimited': '导出请求过于频繁，请稍后重试',
    'exploration.export.noExportableResults': '当前分析任务没有可导出的有效结果',
  },
  en: {
    'error.INTERNAL_ERROR': 'Internal server error',
    'error.VALIDATION_ERROR': 'Validation failed',
    'error.NOT_FOUND': 'Resource not found',
    'error.UNAUTHORIZED': 'Authentication required or session expired',
    'error.FORBIDDEN': 'Permission denied',
    'error.CONFLICT': 'Resource conflict',
    'error.TASK_ALREADY_ACTIVE': 'Conversation already has an active task',
    'error.RATE_LIMITED': 'Too many requests, please try again later',
    'error.EXPORT_LIMIT_EXCEEDED': 'Export exceeds the configured limit; please narrow your scope and retry',
    'error.DATABASE_UNAVAILABLE': 'Platform database is unavailable',
    'error.SERVICE_UNAVAILABLE': 'Service unavailable',
    'health.status.ok': 'Ready',
    'health.status.failed': 'Failed',
    'health.status.not_configured': 'Not configured',
    'health.status.placeholder': 'Placeholder (M5)',
    'user.status.active': 'Active',
    'user.status.disabled': 'Disabled',
    'invitation.status.pending': 'Pending',
    'invitation.status.used': 'Used',
    'invitation.status.revoked': 'Revoked',
    'invitation.status.expired': 'Expired',
    'audit.outcome.allowed': 'Allowed',
    'audit.outcome.denied': 'Denied',
    'audit.outcome.failed': 'Failed',
    'role.builtin.admin': 'Admin',
    'role.builtin.creator': 'Creator',
    'role.builtin.viewer': 'Viewer',
    'resourceKind.data_source': 'Data Source',
    'resourceKind.page': 'Page',
    'resourceKind.model': 'Model',
    'resourceAction.use': 'Use',
    'resourceAction.manage': 'Manage',
    'resourceAction.view': 'View',
    'resourceAction.edit': 'Edit',
    'resourceAction.publish': 'Publish',
    'resourceAction.delete': 'Delete',
    'auth.invalidCredentials': 'Invalid username or password',
    'auth.accountDisabled': 'User is disabled; please contact an administrator',
    'auth.invalidBootstrapToken': 'Invalid bootstrap token',
    'auth.alreadyBootstrapped': 'Instance is already initialized',
    'auth.bootstrapNotConfigured': 'Bootstrap token is not configured on this instance',
    'auth.invalidRefreshToken': 'Refresh token is invalid or expired',
    'auth.refreshTokenReused':
      'Refresh token reuse detected; session family revoked, please sign in again',
    'auth.sessionRevoked': 'Session has been revoked; please sign in again',
    'auth.rateLimited': 'Too many failed attempts; please try again later',
    'auth.passwordPolicyViolation': 'Password does not meet the current security policy',
    'auth.invalidCurrentPassword': 'Current password is incorrect',
    'auth.sessionNotFound': 'Session not found or already revoked',
    'passwordPolicy.tooShort': 'Password must be at least {{minLength}} characters',
    'passwordPolicy.charClasses':
      'Password must include at least {{requireCharClasses}} character classes (uppercase, lowercase, digit, symbol)',
    'passwordPolicy.containsUsername': 'Password must not contain the username',
    'authz.builtinRoleImmutable': 'Built-in roles are protected and cannot be modified',
    'authz.builtinRoleCannotDelete': 'Built-in roles are protected and cannot be deleted',
    'authz.lastActiveAdmin': 'Cannot remove or disable the last active administrator',
    'authz.roleCodeExists': 'Role code already exists',
    'authz.roleNotFound': 'Role not found',
    'authz.userNotFound': 'One or more specified users do not exist',
    'authz.resourceGrantExists': 'An identical active resource grant already exists',
    'authz.resourceGrantNotFound': 'Resource grant not found',
    'authz.resourceGrantAlreadyRevoked': 'Resource grant has already been revoked',
    'authz.modelGrantRoleOnly': 'Model grants only allow role subjects',
    'authz.modelGrantConcreteIdRequired': 'Model grants require a concrete model UUID',
    'authz.modelGrantActionInvalid': 'Model grants only allow the use action',
    'users.usernameExists': 'Username already exists (case-insensitive)',
    'users.invalidRoles': 'One or more specified roles do not exist',
    'invitation.notFound': 'Invitation link not found',
    'invitation.used': 'Invitation link has already been used',
    'invitation.revoked': 'Invitation link has been revoked',
    'invitation.expired': 'Invitation link has expired',
    'invitation.noValidRoles': 'The preset roles for this invitation are no longer available',
    'permission.user.manage.label': 'Manage Users',
    'permission.user.manage.description':
      'Create, edit, enable/disable local users, reset passwords, and manage invitations',
    'permission.role.manage.label': 'Manage Roles & Grants',
    'permission.role.manage.description':
      'View built-in roles and manage custom roles, role members, and resource grants',
    'permission.system.settings.read.label': 'Read System Settings',
    'permission.system.settings.read.description':
      'View instance configuration, password policy, session TTL, and audit retention',
    'permission.system.settings.write.label': 'Write System Settings',
    'permission.system.settings.write.description':
      'Update instance name, default locale, password policy, and retention settings',
    'permission.audit.read.label': 'Read Audit Logs',
    'permission.audit.read.description': 'Query operation audit logs and access audit logs',
    'permission.chat.use.label': 'Use Chat Workspace',
    'permission.chat.use.description': 'Start AI analytics chats and inspect recent conversations',
    'permission.page.view.label': 'View Pages',
    'permission.page.view.description': 'Browse authorized analytics pages and published views',
    'permission.page.create.label': 'Create Pages',
    'permission.page.create.description': 'Generate and edit analytics pages in the workspace',
    'permission.page.publish.label': 'Publish Pages',
    'permission.page.publish.description': 'Publish draft pages for team access',
    'permission.data_source.use.label': 'Use Data Sources',
    'permission.data_source.use.description':
      'Browse and query authorized read-only business data sources',
    'permission.data_source.manage.label': 'Manage Data Sources',
    'permission.data_source.manage.description':
      'Configure read-only business data source connections and schema scopes',
    'permission.sql_workbench.use.label': 'Use SQL Workbench',
    'permission.sql_workbench.use.description':
      'Author and run read-only queries in the SQL Workbench',
    'permission.model.manage.label': 'Manage Model Providers',
    'permission.model.manage.description': 'Configure LLM providers and model routing policies',
    'permission.export.use.label': 'Export Exploration Results',
    'permission.export.use.description':
      'Export authorized exploration results as CSV or Markdown',
    'system.settingVersionConflict':
      'System setting was modified by another session; please reload and retry',
    'system.settingNotFound': 'System setting not found',
    'system.duplicateSettingKey': 'Duplicate system setting key in update request',
    'system.invalidTimeRange': 'Start time must not be after end time',
    'dialect.postgresql': 'PostgreSQL',
    'dialect.mysql': 'MySQL',
    'dialect.mssql': 'SQL Server',
    'dialect.dmdb': 'DM8',
    'dialect.reason.DRIVER_NOT_INSTALLED': 'Database driver is not installed',
    'dialect.reason.DRIVER_LOAD_FAILED': 'Database driver failed to load',
    'dialect.reason.DISABLED_BY_CONFIG': 'Dialect is disabled by instance configuration',
    'dataSource.notFound': 'Data source not found',
    'dataSource.disabled': 'Data source is disabled',
    'dataSource.driverUnavailable': 'Database dialect driver is unavailable',
    'dataSource.hostBlocked': 'Target host address is blocked by security policy',
    'dataSource.selfConnectBlocked': 'Connecting directly to the ABI platform database is forbidden',
    'dataSource.loopbackBlocked': 'Loopback addresses are forbidden in production',
    'dataSource.invalidConnectionConfig': 'Connection configuration is invalid or contains forbidden fields',
    'dataSource.reenterPasswordOnTargetChange':
      'Please re-enter the database password when changing host, port, username, or disabling TLS',
    'dataSource.secretDecryptionFailed': 'Failed to decrypt data source credential',
    'dataSource.connectionFailed': 'Failed to connect to business database',
    'dataSource.tlsFailed': 'TLS certificate verification or handshake failed',
    'dataSource.authFailed': 'Business database authentication failed',
    'dataSource.timeout': 'Connection or query timed out',
    'dataSource.databaseNotFound': 'Target database not found',
    'dataSource.rateLimited': 'Too many connection test attempts, please try again later',
    'dataSource.permissionDenied': 'Permission denied for this data source',
    'dataSource.invalidApprovedColumn': 'Approved scope contains an invalid, wildcard, or unknown column not present in the latest snapshot',
    'dataSource.demoNotConfigured': 'Isolated demo database credentials are not configured',
    'dataSource.egressPolicyRelaxForbidden':
      'Column-level egress settings can only tighten and never relax the data source egress policy ceiling',
    'dataSource.invalidEgressConfig': 'Invalid combination of column egress mode and masking rule',
    'controlledQuery.readOnlyViolation': 'Controlled queries allow only read-only SELECT statements',
    'controlledQuery.scopeViolation': 'Query references tables or columns outside the approved scope',
    'controlledQuery.wildcardForbidden': 'SELECT * and alias.* are forbidden; list columns explicitly',
    'controlledQuery.ambiguousColumn': 'Ambiguous unqualified column; qualify column with a table alias',
    'controlledQuery.driftedColumn': 'Query references a drifted or missing column',
    'controlledQuery.unanalyzableSql': 'SQL syntax or construct cannot be statically scope-checked and was rejected',
    'controlledQuery.invalidParam': 'Named parameter is missing, undeclared, or invalid',
    'controlledQuery.timeout': 'Query execution timed out',
    'controlledQuery.cancelled': 'Query was cancelled',
    'controlledQuery.concurrencyLimited': 'Concurrent query limit reached, please try again later',
    'controlledQuery.failed': 'Controlled query execution failed',
    'conversation.notFound': 'Conversation not found',
    'conversation.activeTaskExists': 'Conversation has an active task; wait for completion or cancel it before archiving or deleting',
    'task.notFound': 'Task or receipt not found',
    'task.alreadyActive': 'Conversation already has an active task; wait for completion or cancel it first',
    'task.requestFingerprintMismatch': 'Client request ID was already used with different request content',
    'task.requestSealed': 'Client request ID has been sealed; late submission rejected',
    'task.conversationArchived': 'Conversation is archived; restore it before sending new tasks',
    'task.modelUnavailable': 'Selected model is missing, unavailable, or not authorized for this user',
    'task.modelReconfirmationRequired': 'The conversation’s previous model is unavailable; please reconfirm which model to use',
    'task.crossProviderConfirmationRequired': 'Confirm whether to include compliant history or send only this turn before switching provider configuration, endpoint, or protocol',
    'task.recipientChanged': 'The confirmed recipient configuration changed before submission; please reconfirm',
    'task.modelSelectionRequired': 'Please select an available model to send this task',
    'task.relatedTaskRequired': 'Regenerate and continue actions require relatedTaskId',
    'task.relatedTaskUnexpected': 'Send action must not specify relatedTaskId',
    'task.relatedTaskNotFound': 'Related task not found or access denied',
    'task.relatedTaskCrossConversation': 'Referencing a task from another conversation is forbidden',
    'task.relatedTaskNotTerminal': 'Related task must be in a terminal state before regenerating or continuing',
    'task.relatedTaskNotContinuable': 'Only incomplete non-security-terminated tasks can be continued',
    'task.continueForbiddenSecurity': 'Tasks terminated for security reasons cannot be continued',
    'task.relatedUserMessageMissing': 'Related task is missing a readable user message',
    'task.userConcurrencyLimited': 'Per-user active task limit reached (2)',
    'task.globalConcurrencyLimited': 'Global active task limit reached (8)',
    'task.rateLimited': 'Task admission rate limit exceeded (max 20 per minute per user)',
    'task.invalidTransition': 'Invalid task status transition',
    'task.skillUnavailable': 'Selected skill does not exist or is unavailable',
    'task.skillIntegrityFailed': 'Selected skill failed integrity verification and was refused',
    'modelProvider.notFound': 'Model provider not found',
    'modelProvider.archived': 'Archived model provider cannot be modified',
    'modelProvider.invalidBaseUrl': 'Model provider base URL is invalid or contains forbidden fields',
    'modelProvider.publicHttpBlocked': 'Public HTTP is forbidden; use HTTPS instead',
    'modelProvider.privateHttpConfirmationRequired':
      'Private HTTP transmits data in plaintext and requires explicit risk confirmation',
    'modelProvider.hostBlocked': 'Target address is blocked by outbound security policy',
    'modelProvider.loopbackBlocked': 'Loopback addresses are forbidden in production',
    'modelProvider.redirectBlocked': 'HTTP redirects are forbidden for outbound model requests',
    'modelProvider.reenterCredentialsOnTargetChange':
      'Re-enter credentials or explicitly select no authentication after changing protocol, host, port, or base path',
    'modelProvider.invalidExtraHeaders':
      'Extra headers exceed limits or attempt to override controlled headers',
    'modelProvider.secretKeyNotConfigured':
      'MODEL_SECRET_KEY is not configured; cannot encrypt or decrypt model credentials',
    'modelProvider.secretDecryptionFailed': 'Failed to decrypt model credential',
    'modelProvider.connectionFailed': 'Failed to connect to model provider',
    'modelProvider.tlsFailed': 'Model provider TLS certificate verification or handshake failed',
    'modelProvider.timeout': 'Connection to model provider timed out',
    'model.notFound': 'Model not found',
    'model.archived': 'Archived model cannot be modified',
    'model.providerArchived': 'Parent model provider is archived; cannot modify or create models',
    'model.invalidOutputLimit': 'maxOutputTokens must not exceed contextWindowTokens',
    'model.notChatReady': 'Model has not passed required text and streaming capability probes',
    'model.probeRateLimited': 'Capability probe rate limit exceeded (max 5 per minute per admin)',
    'model.probeConcurrencyLimited': 'Global capability probe concurrency limit reached (max 2)',
    'model.probeConfigChanged': 'Model or provider configuration changed during probe; stale result was not applied',
    'model.probeTimeout': 'Capability probe exceeded the 30-second overall timeout',
    'model.probeBudgetExceeded': 'Capability probe reached the maximum call budget (3 calls)',
    'model.probeProviderDisabled': 'Provider is disabled and cannot be probed',
    'model.probeModelDisabled': 'Model is disabled and cannot be probed',
    'semanticSuggestion.modelAccessDenied': 'You are not authorized to use the selected model for semantic suggestions',
    'semanticSuggestion.modelUnavailable': 'Selected model or provider is disabled or not ready for invocation',
    'semanticSuggestion.noApprovedScope': 'No approved tables or columns are available to generate semantic suggestions',
    'semanticSuggestion.rateLimited': 'Semantic suggestion rate limit exceeded (max 5 per minute per admin)',
    'semanticSuggestion.concurrencyLimited': 'Global semantic suggestion concurrency limit reached (max 2)',
    'semanticSuggestion.timeout': 'Semantic suggestion generation timed out (60-second limit)',
    'semanticSuggestion.invalidModelOutput': 'Model output failed structured semantic suggestion validation',
    'semanticSuggestion.upstreamFailed': 'Failed to invoke model for semantic suggestions; please try again later',
    'semanticCatalog.entryNotFound': 'Semantic entry not found',
    'semanticCatalog.duplicateRelation': 'A relation with the same source and target columns already exists',
    'semanticCatalog.duplicateTermCode': 'A term or metric with the same code already exists',
    'exploration.export.permissionDenied': 'You do not have permission to export this exploration result',
    'exploration.export.dataSourceExportDisabled': 'Exports are disabled for this data source',
    'exploration.export.dataSourceInactive': 'Associated data source is inactive; export denied',
    'exploration.export.scopeDrifted': 'Schema drift detected on referenced columns; export denied',
    'exploration.export.unapprovedColumn': 'Result references columns outside the Approved Scope; export denied',
    'exploration.export.expired': 'This exploration result has expired or its rows were purged',
    'exploration.export.notFound': 'Exportable exploration result or presentation not found',
    'exploration.export.rowLimitExceeded': 'Export exceeds the maximum row limit; narrow your scope and retry',
    'exploration.export.byteLimitExceeded': 'Export exceeds the maximum byte size limit; reduce columns or narrow your scope and retry',
    'exploration.export.rateLimited': 'Export rate limit exceeded; please try again later',
    'exploration.export.noExportableResults': 'This task has no exportable results',
  },
};

export function translateSharedMessage(locale: Locale, key: string, fallback?: string): string {
  return SHARED_MESSAGES[locale][key] ?? SHARED_MESSAGES[DEFAULT_LOCALE][key] ?? fallback ?? key;
}

export function getDefaultErrorMessage(locale: Locale, errorCode: ApiErrorCode): string {
  return translateSharedMessage(locale, `error.${errorCode}`);
}
