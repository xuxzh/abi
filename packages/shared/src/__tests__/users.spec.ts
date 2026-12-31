import { describe, expect, it } from 'vitest';
import {
  AcceptInvitationRequestSchema,
  AssignableRolesResponseSchema,
  CreateInvitationRequestSchema,
  CreateInvitationResponseSchema,
  CreateUserRequestSchema,
  INVITATION_STATUSES,
  InvitationListQuerySchema,
  InvitationPreviewResponseSchema,
  InvitationSummarySchema,
  ResetUserPasswordRequestSchema,
  UpdateUserRequestSchema,
  UpdateUserStatusRequestSchema,
  UserListQuerySchema,
  UserSummarySchema,
  deriveInvitationStatus,
} from '../users.js';

const ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const INVITE_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-31T10:00:00.000Z');

describe('@abi/shared users & invitations contracts', () => {
  it('validates user list query defaults and trims empty filters', () => {
    expect(UserListQuerySchema.parse({})).toEqual({
      page: 1,
      pageSize: 20,
    });

    expect(
      UserListQuerySchema.parse({
        keyword: '  alice  ',
        status: 'active',
        roleId: ROLE_ID,
        page: '2',
        pageSize: '50',
      }),
    ).toEqual({
      keyword: 'alice',
      status: 'active',
      roleId: ROLE_ID,
      page: 2,
      pageSize: 50,
    });

    expect(
      UserListQuerySchema.parse({
        keyword: '   ',
        status: '',
        roleId: '',
      }),
    ).toEqual({
      page: 1,
      pageSize: 20,
    });

    expect(UserListQuerySchema.safeParse({ status: 'deleted' }).success).toBe(false);
    expect(UserListQuerySchema.safeParse({ roleId: 'not-a-uuid' }).success).toBe(false);
  });

  it('rejects passwordHash on UserSummarySchema', () => {
    const valid = {
      id: USER_ID,
      username: 'alice',
      displayName: 'Alice',
      email: 'alice@example.com',
      status: 'active',
      locale: 'zh-CN',
      roles: [{ id: ROLE_ID, code: 'viewer', name: 'Viewer', isBuiltin: true }],
      createdAt: '2026-12-31T09:00:00.000Z',
      updatedAt: '2026-12-31T09:00:00.000Z',
    };
    expect(UserSummarySchema.safeParse(valid).success).toBe(true);
    expect(
      UserSummarySchema.safeParse({
        ...valid,
        passwordHash: 'scrypt$secret',
      }).success,
    ).toBe(false);
  });

  it('enforces create/update/status/reset-password user contracts', () => {
    expect(
      CreateUserRequestSchema.parse({
        username: 'alice',
        displayName: 'Alice',
        email: '',
        password: 'StrongPassword!1',
        roleIds: [ROLE_ID],
      }),
    ).toEqual({
      username: 'alice',
      displayName: 'Alice',
      email: null,
      password: 'StrongPassword!1',
      roleIds: [ROLE_ID],
    });

    expect(
      CreateUserRequestSchema.safeParse({
        username: 'alice',
        displayName: 'Alice',
        password: 'StrongPassword!1',
        roleIds: [],
      }).success,
    ).toBe(false);

    expect(UpdateUserRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateUserRequestSchema.safeParse({ roleIds: [] }).success).toBe(false);
    expect(
      UpdateUserRequestSchema.parse({
        displayName: 'Alice Updated',
        email: 'alice@example.com',
        roleIds: [ROLE_ID],
      }),
    ).toEqual({
      displayName: 'Alice Updated',
      email: 'alice@example.com',
      roleIds: [ROLE_ID],
    });

    expect(UpdateUserStatusRequestSchema.safeParse({ status: 'disabled' }).success).toBe(true);
    expect(UpdateUserStatusRequestSchema.safeParse({ status: 'banned' }).success).toBe(false);

    expect(ResetUserPasswordRequestSchema.safeParse({ newPassword: 'x' }).success).toBe(true);
    expect(ResetUserPasswordRequestSchema.safeParse({ newPassword: '' }).success).toBe(false);
  });

  it('derives invitation status strictly in precedence order: revoked > used > expired > pending', () => {
    expect(INVITATION_STATUSES).toEqual(['pending', 'used', 'revoked', 'expired']);

    expect(
      deriveInvitationStatus(
        {
          usedAt: null,
          revokedAt: null,
          expiresAt: new Date('2026-12-31T10:00:01.000Z'),
        },
        NOW,
      ),
    ).toBe('pending');

    expect(
      deriveInvitationStatus(
        {
          usedAt: null,
          revokedAt: null,
          expiresAt: new Date('2026-12-31T10:00:00.000Z'),
        },
        NOW,
      ),
    ).toBe('expired');

    expect(
      deriveInvitationStatus(
        {
          usedAt: new Date('2026-12-31T09:00:00.000Z'),
          revokedAt: null,
          expiresAt: new Date('2026-12-30T09:00:00.000Z'),
        },
        NOW,
      ),
    ).toBe('used');

    expect(
      deriveInvitationStatus(
        {
          usedAt: null,
          revokedAt: new Date('2026-12-31T09:30:00.000Z'),
          expiresAt: new Date('2026-12-30T09:00:00.000Z'),
        },
        NOW,
      ),
    ).toBe('revoked');
  });

  it('enforces invitation contracts and forbids leaking token/tokenHash on summary items', () => {
    expect(CreateInvitationRequestSchema.parse({ roleIds: [ROLE_ID] })).toEqual({
      roleIds: [ROLE_ID],
      expiresInHours: 72,
      suggestedUsername: null,
      email: null,
      note: null,
    });

    expect(
      CreateInvitationRequestSchema.safeParse({ roleIds: [ROLE_ID], expiresInHours: 0 }).success,
    ).toBe(false);
    expect(
      CreateInvitationRequestSchema.safeParse({ roleIds: [ROLE_ID], expiresInHours: 169 }).success,
    ).toBe(false);
    expect(CreateInvitationRequestSchema.safeParse({ roleIds: [] }).success).toBe(false);

    expect(InvitationListQuerySchema.parse({ status: 'pending' })).toEqual({
      status: 'pending',
      page: 1,
      pageSize: 20,
    });

    const summary = {
      id: INVITE_ID,
      status: 'pending',
      roles: [{ id: ROLE_ID, code: 'creator', name: 'Creator', isBuiltin: true }],
      suggestedUsername: 'newbie',
      email: 'newbie@example.com',
      note: 'Welcome',
      expiresAt: '2027-01-03T10:00:00.000Z',
      usedAt: null,
      usedByUserId: null,
      usedByUsername: null,
      revokedAt: null,
      revokedBy: null,
      createdBy: USER_ID,
      createdByUsername: 'admin',
      createdAt: '2026-12-31T10:00:00.000Z',
    };

    expect(InvitationSummarySchema.safeParse(summary).success).toBe(true);
    expect(InvitationSummarySchema.safeParse({ ...summary, tokenHash: 'abc' }).success).toBe(false);
    expect(InvitationSummarySchema.safeParse({ ...summary, inviteToken: 'raw' }).success).toBe(
      false,
    );

    expect(
      CreateInvitationResponseSchema.safeParse({
        invitation: summary,
        inviteToken: 'opaque-token-value',
        inviteUrl: '/invite/opaque-token-value',
      }).success,
    ).toBe(true);

    expect(
      InvitationPreviewResponseSchema.safeParse({
        valid: true,
        status: 'pending',
        suggestedUsername: 'newbie',
        email: 'newbie@example.com',
        note: 'Welcome',
        roles: [{ id: ROLE_ID, code: 'creator', name: 'Creator', isBuiltin: true }],
        expiresAt: '2027-01-03T10:00:00.000Z',
      }).success,
    ).toBe(true);

    expect(
      AcceptInvitationRequestSchema.safeParse({
        username: 'newbie',
        displayName: 'New User',
        password: 'StrongPassword!1',
      }).success,
    ).toBe(true);

    expect(
      AssignableRolesResponseSchema.safeParse({
        items: [{ id: ROLE_ID, code: 'creator', name: 'Creator', isBuiltin: true }],
      }).success,
    ).toBe(true);
  });
});
