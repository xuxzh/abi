export {
  CurrentAuth,
  authContextToUser,
  getRequestAuth,
  setRequestAuth,
  type AuthContext,
} from './auth-context.js';
export { AuthGuard, extractBearerToken } from './auth.guard.js';
export { AuthService } from './auth.service.js';
export {
  AuthorizationService,
  type AssertLastActiveAdminOptions,
  type PermissionCheckResult,
  type ResourceAccessCheckResult,
  type ResourceAccessQuery,
} from './authorization.service.js';
export { ForbiddenAuditListener } from './forbidden-audit.listener.js';
export { IdentityModule } from './identity.module.js';
export { InvitationsService } from './invitations.service.js';
export { PasswordService } from './password.service.js';
export {
  PermissionGuard,
  REQUIRED_PERMISSIONS_META_KEY,
  RequirePermissions,
} from './permission.guard.js';
export { RolesService, type RoleMutationAuditMeta } from './roles.service.js';
export { ResourceGrantsService } from './resource-grants.service.js';
export {
  RATE_LIMIT_META_KEY,
  RateLimit,
  RateLimitGuard,
  buildRateLimitBucketKey,
  getRequestRateLimitKey,
  type RateLimitMetadata,
} from './rate-limit.guard.js';
export {
  RateLimitService,
  type RateLimitCheckResult,
  type RateLimitOverrides,
} from './rate-limit.service.js';
export {
  SessionService,
  type CreatedSessionResult,
  type RequestClientMeta,
  type VerifiedAccessTokenPayload,
} from './session.service.js';
export { SetupService } from './setup.service.js';
export { UsersService } from './users.service.js';
export {
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  constantTimeEqualSha256,
  extractClientIp,
  extractUserAgent,
  generateOpaqueToken,
  isSecureRequest,
  sha256Hex,
} from './token.util.js';
