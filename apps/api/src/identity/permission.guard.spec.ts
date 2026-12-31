import type { FunctionPermission } from '@abi/shared';
import { ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import type { AuthContext } from './auth-context.js';
import { setRequestAuth } from './auth-context.js';
import type { AuthorizationService } from './authorization.service.js';
import {
  PermissionGuard,
  REQUIRED_PERMISSIONS_META_KEY,
  RequirePermissions,
} from './permission.guard.js';

function createExecutionContext(
  request: Partial<Request>,
  handler: (...args: unknown[]) => unknown,
  controllerClass: new (...args: never[]) => unknown,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
    getHandler: () => handler,
    getClass: () => controllerClass,
  } as unknown as ExecutionContext;
}

class SampleController {
  @RequirePermissions('role.manage')
  manageRoles(): void {
    // noop
  }

  @RequirePermissions('data_source.use', 'sql_workbench.use')
  runSql(): void {
    // noop
  }

  openAuthed(): void {
    // noop
  }
}

const SAMPLE_AUTH: AuthContext = {
  userId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  tokenFamilyId: '33333333-3333-4333-8333-333333333333',
  username: 'alice',
  displayName: 'Alice',
  email: null,
  status: 'active',
  locale: 'en',
  roles: [],
  permissions: [],
};

describe('PermissionGuard & @RequirePermissions', () => {
  const reflector = new Reflector();

  it('attaches required permissions metadata cleanly via @RequirePermissions', () => {
    const meta = reflector.get<FunctionPermission[]>(
      REQUIRED_PERMISSIONS_META_KEY,
      SampleController.prototype.runSql,
    );
    expect(meta).toEqual(['data_source.use', 'sql_workbench.use']);
  });

  it('allows routes with no required permissions', async () => {
    const stubAuthz = {
      checkPermissions: async () => {
        throw new Error('should not be called');
      },
    } as unknown as AuthorizationService;

    const guard = new PermissionGuard(reflector, stubAuthz);
    const req = {} as Request;
    const ctx = createExecutionContext(req, SampleController.prototype.openAuthed, SampleController);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('rejects with 401 when AuthContext is missing on a protected route', async () => {
    const stubAuthz = {
      checkPermissions: async () => ({ allowed: true, effective: ['role.manage'], missing: [] }),
    } as unknown as AuthorizationService;

    const guard = new PermissionGuard(reflector, stubAuthz);
    const req = {} as Request;
    const ctx = createExecutionContext(req, SampleController.prototype.manageRoles, SampleController);
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('checks live effective permissions and throws ForbiddenException with auditContext when missing', async () => {
    const calls: Array<{ userId: string; required: readonly FunctionPermission[] }> = [];
    const stubAuthz = {
      checkPermissions: async (userId: string, required: readonly FunctionPermission[]) => {
        calls.push({ userId, required });
        return {
          allowed: false,
          effective: ['data_source.use'] as FunctionPermission[],
          missing: ['sql_workbench.use'] as FunctionPermission[],
        };
      },
    } as unknown as AuthorizationService;

    const guard = new PermissionGuard(reflector, stubAuthz);
    const req = {} as Request;
    setRequestAuth(req, SAMPLE_AUTH);
    const ctx = createExecutionContext(req, SampleController.prototype.runSql, SampleController);

    let caught: unknown;
    try {
      await guard.canActivate(ctx);
    } catch (error) {
      caught = error;
    }

    expect(calls).toEqual([
      { userId: SAMPLE_AUTH.userId, required: ['data_source.use', 'sql_workbench.use'] },
    ]);
    expect(caught).toBeInstanceOf(ForbiddenException);
    const body = (caught as ForbiddenException).getResponse() as Record<string, unknown>;
    expect(body.errorCode).toBe('FORBIDDEN');
    expect(body.messageKey).toBe('error.FORBIDDEN');
    expect(body.auditContext).toEqual({
      action: 'authz.permission_denied',
      requiredPermissions: ['data_source.use', 'sql_workbench.use'],
      missingPermissions: ['sql_workbench.use'],
    });
  });

  it('allows access when live effective permissions satisfy all required permissions', async () => {
    const stubAuthz = {
      checkPermissions: async () => ({
        allowed: true,
        effective: ['role.manage'] as FunctionPermission[],
        missing: [] as FunctionPermission[],
      }),
    } as unknown as AuthorizationService;

    const guard = new PermissionGuard(reflector, stubAuthz);
    const req = {} as Request;
    setRequestAuth(req, SAMPLE_AUTH);
    const ctx = createExecutionContext(req, SampleController.prototype.manageRoles, SampleController);

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });
});
