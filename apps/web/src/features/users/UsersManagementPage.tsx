import type {
  AuthUserRole,
  CreateInvitationResponse,
  InvitationStatus,
  UserStatus,
  UserSummary,
} from '@abi/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, KeyRound, Plus, RefreshCw, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from '@/components/ui';
import { ApiClientError } from '@/lib/http';
import {
  ASSIGNABLE_ROLES_QUERY_KEY,
  INVITATIONS_QUERY_KEY,
  USERS_QUERY_KEY,
  createInvitation,
  createUser,
  fetchAssignableRoles,
  fetchInvitations,
  fetchUsers,
  resetUserPassword,
  revokeInvitation,
  updateUser,
  updateUserStatus,
} from './users-api';

type ActiveTab = 'users' | 'invitations';

const PAGE_SIZE = 20;

function formatApiError(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.errors && error.errors.length > 0) {
      return `${error.message}: ${error.errors.map((e) => e.message).join('; ')}`;
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function toggleRoleSelection(current: readonly string[], roleId: string): string[] {
  return current.includes(roleId)
    ? current.filter((id) => id !== roleId)
    : [...current, roleId];
}

function RoleCheckboxes({
  roles,
  selectedRoleIds,
  onToggle,
  prefix,
}: {
  readonly roles: readonly AuthUserRole[];
  readonly selectedRoleIds: readonly string[];
  readonly onToggle: (roleId: string) => void;
  readonly prefix: string;
}) {
  return (
    <div className="flex flex-wrap gap-3">
      {roles.map((role) => {
        const checked = selectedRoleIds.includes(role.id);
        const inputId = `${prefix}-role-${role.id}`;
        return (
          <label
            key={role.id}
            htmlFor={inputId}
            className="flex cursor-pointer items-center gap-1.5 rounded-sm border border-border px-2.5 py-1.5 text-sm"
          >
            <input
              id={inputId}
              type="checkbox"
              checked={checked}
              onChange={() => onToggle(role.id)}
              className="h-3.5 w-3.5 accent-primary"
            />
            <span>{role.name}</span>
          </label>
        );
      })}
    </div>
  );
}

function InvitationStatusBadge({ status }: { readonly status: InvitationStatus }) {
  const { t } = useTranslation('users');
  switch (status) {
    case 'pending':
      return <Badge variant="default">{t('invitationStatusPending')}</Badge>;
    case 'used':
      return <Badge variant="success">{t('invitationStatusUsed')}</Badge>;
    case 'revoked':
      return <Badge variant="destructive">{t('invitationStatusRevoked')}</Badge>;
    case 'expired':
    default:
      return <Badge variant="secondary">{t('invitationStatusExpired')}</Badge>;
  }
}

export function UsersManagementPage() {
  const { t } = useTranslation(['users', 'common', 'auth']);
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<ActiveTab>('users');
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );

  // User filters & pagination
  const [keywordInput, setKeywordInput] = useState('');
  const [appliedKeyword, setAppliedKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState<UserStatus | ''>('');
  const [roleFilter, setRoleFilter] = useState('');
  const [userPage, setUserPage] = useState(1);

  // User modals/panels
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newUserRoleIds, setNewUserRoleIds] = useState<string[]>([]);

  const [editingUser, setEditingUser] = useState<UserSummary | null>(null);
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editRoleIds, setEditRoleIds] = useState<string[]>([]);

  const [resettingUser, setResettingUser] = useState<UserSummary | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState('');
  const [resetConfirmValue, setResetConfirmValue] = useState('');

  // Invitation filters & pagination
  const [invStatusFilter, setInvStatusFilter] = useState<InvitationStatus | ''>('');
  const [invPage, setInvPage] = useState(1);

  // Create invitation panel & one-time link alert (memory only — cleared on dismiss/refresh)
  const [showCreateInvite, setShowCreateInvite] = useState(false);
  const [invRoleIds, setInvRoleIds] = useState<string[]>([]);
  const [invExpiresHours, setInvExpiresHours] = useState('72');
  const [invSuggestedUsername, setInvSuggestedUsername] = useState('');
  const [invEmail, setInvEmail] = useState('');
  const [invNote, setInvNote] = useState('');
  const [oneTimeInvite, setOneTimeInvite] = useState<CreateInvitationResponse | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [busy, setBusy] = useState(false);

  const rolesQuery = useQuery({
    queryKey: ASSIGNABLE_ROLES_QUERY_KEY,
    queryFn: ({ signal }) => fetchAssignableRoles(signal),
  });
  const assignableRoles = rolesQuery.data?.items ?? [];

  const usersQuery = useQuery({
    queryKey: [
      ...USERS_QUERY_KEY,
      { keyword: appliedKeyword, status: statusFilter, roleId: roleFilter, page: userPage },
    ],
    queryFn: ({ signal }) =>
      fetchUsers(
        {
          keyword: appliedKeyword,
          status: statusFilter,
          roleId: roleFilter,
          page: userPage,
          pageSize: PAGE_SIZE,
        },
        signal,
      ),
  });

  const invitationsQuery = useQuery({
    queryKey: [...INVITATIONS_QUERY_KEY, { status: invStatusFilter, page: invPage }],
    queryFn: ({ signal }) =>
      fetchInvitations({ status: invStatusFilter, page: invPage, pageSize: PAGE_SIZE }, signal),
    enabled: tab === 'invitations',
  });

  function clearFeedback(): void {
    setFeedback(null);
  }

  function handleUserFilterSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setUserPage(1);
    setAppliedKeyword(keywordInput.trim());
  }

  async function handleCreateUser(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    clearFeedback();
    if (newUserRoleIds.length === 0) {
      setFeedback({ kind: 'error', message: t('users:rolesRequired') });
      return;
    }
    setBusy(true);
    try {
      await createUser({
        username: newUsername.trim(),
        displayName: newDisplayName.trim(),
        email: newEmail.trim() || null,
        password: newPassword,
        roleIds: newUserRoleIds,
      });
      setShowCreateUser(false);
      setNewUsername('');
      setNewDisplayName('');
      setNewEmail('');
      setNewPassword('');
      setNewUserRoleIds([]);
      setFeedback({ kind: 'success', message: t('users:userCreated') });
      await queryClient.invalidateQueries({ queryKey: USERS_QUERY_KEY });
    } catch (error) {
      setFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      setBusy(false);
    }
  }

  function startEditUser(target: UserSummary): void {
    clearFeedback();
    setShowCreateUser(false);
    setResettingUser(null);
    setEditingUser(target);
    setEditDisplayName(target.displayName);
    setEditEmail(target.email ?? '');
    setEditRoleIds(target.roles.map((r) => r.id));
  }

  async function handleSaveEditUser(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!editingUser) return;
    clearFeedback();
    if (editRoleIds.length === 0) {
      setFeedback({ kind: 'error', message: t('users:rolesRequired') });
      return;
    }
    setBusy(true);
    try {
      await updateUser(editingUser.id, {
        displayName: editDisplayName.trim(),
        email: editEmail.trim() || null,
        roleIds: editRoleIds,
      });
      setEditingUser(null);
      setFeedback({ kind: 'success', message: t('users:userUpdated') });
      await queryClient.invalidateQueries({ queryKey: USERS_QUERY_KEY });
    } catch (error) {
      setFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleUserStatus(target: UserSummary): Promise<void> {
    clearFeedback();
    const nextStatus: UserStatus = target.status === 'active' ? 'disabled' : 'active';
    setBusy(true);
    try {
      await updateUserStatus(target.id, nextStatus);
      setFeedback({
        kind: 'success',
        message: nextStatus === 'disabled' ? t('users:userDisabled') : t('users:userEnabled'),
      });
      await queryClient.invalidateQueries({ queryKey: USERS_QUERY_KEY });
    } catch (error) {
      setFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      setBusy(false);
    }
  }

  function startResetPassword(target: UserSummary): void {
    clearFeedback();
    setShowCreateUser(false);
    setEditingUser(null);
    setResettingUser(target);
    setResetPasswordValue('');
    setResetConfirmValue('');
  }

  async function handleResetPassword(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!resettingUser) return;
    clearFeedback();
    if (resetPasswordValue !== resetConfirmValue) {
      setFeedback({ kind: 'error', message: t('auth:passwordMismatch') });
      return;
    }
    setBusy(true);
    try {
      const result = await resetUserPassword(resettingUser.id, resetPasswordValue);
      setResettingUser(null);
      setResetPasswordValue('');
      setResetConfirmValue('');
      setFeedback({
        kind: 'success',
        message: t('users:passwordResetSuccess', { count: result.revokedSessionCount }),
      });
      await queryClient.invalidateQueries({ queryKey: USERS_QUERY_KEY });
    } catch (error) {
      setFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateInvitation(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    clearFeedback();
    if (invRoleIds.length === 0) {
      setFeedback({ kind: 'error', message: t('users:rolesRequired') });
      return;
    }
    setBusy(true);
    try {
      const created = await createInvitation({
        roleIds: invRoleIds,
        expiresInHours: Number(invExpiresHours) || 72,
        suggestedUsername: invSuggestedUsername.trim() || null,
        email: invEmail.trim() || null,
        note: invNote.trim() || null,
      });
      setOneTimeInvite(created);
      setCopiedInvite(false);
      setShowCreateInvite(false);
      setInvRoleIds([]);
      setInvExpiresHours('72');
      setInvSuggestedUsername('');
      setInvEmail('');
      setInvNote('');
      await queryClient.invalidateQueries({ queryKey: INVITATIONS_QUERY_KEY });
    } catch (error) {
      setFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeInvitation(invitationId: string): Promise<void> {
    clearFeedback();
    setBusy(true);
    try {
      await revokeInvitation(invitationId);
      setFeedback({ kind: 'success', message: t('users:invitationRevoked') });
      await queryClient.invalidateQueries({ queryKey: INVITATIONS_QUERY_KEY });
    } catch (error) {
      setFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyInviteUrl(): Promise<void> {
    if (!oneTimeInvite) return;
    const absoluteUrl = `${window.location.origin}${oneTimeInvite.inviteUrl}`;
    try {
      await navigator.clipboard.writeText(absoluteUrl);
      setCopiedInvite(true);
    } catch {
      setFeedback({ kind: 'error', message: t('users:copyFailed') });
    }
  }

  const usersTotal = usersQuery.data?.total ?? 0;
  const usersTotalPages = Math.max(1, Math.ceil(usersTotal / PAGE_SIZE));
  const invTotal = invitationsQuery.data?.total ?? 0;
  const invTotalPages = Math.max(1, Math.ceil(invTotal / PAGE_SIZE));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold tracking-tight">{t('users:title')}</h3>
          <p className="text-sm text-muted-foreground">{t('users:subtitle')}</p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant={tab === 'users' ? 'default' : 'secondary'}
            size="sm"
            onClick={() => {
              clearFeedback();
              setTab('users');
            }}
          >
            {t('users:tabUsers')}
          </Button>
          <Button
            type="button"
            variant={tab === 'invitations' ? 'default' : 'secondary'}
            size="sm"
            onClick={() => {
              clearFeedback();
              setTab('invitations');
            }}
          >
            {t('users:tabInvitations')}
          </Button>
        </div>
      </div>

      {feedback && (
        <Alert variant={feedback.kind === 'error' ? 'destructive' : 'default'}>
          <div className="flex items-center justify-between gap-3">
            <span>{feedback.message}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t('common:dismiss')}
              onClick={clearFeedback}
              className="h-6 w-6 p-0"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        </Alert>
      )}

      {tab === 'users' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <form onSubmit={handleUserFilterSubmit} className="flex flex-wrap items-center gap-2">
              <Input
                value={keywordInput}
                onChange={(e) => setKeywordInput(e.target.value)}
                placeholder={t('users:searchPlaceholder')}
                className="w-56"
              />
              <select
                aria-label={t('users:colStatus')}
                value={statusFilter}
                onChange={(e) => {
                  setUserPage(1);
                  setStatusFilter(e.target.value as UserStatus | '');
                }}
                className="h-9 rounded-sm border border-input bg-card px-2.5 text-sm text-foreground"
              >
                <option value="">{t('users:statusAll')}</option>
                <option value="active">{t('users:statusActive')}</option>
                <option value="disabled">{t('users:statusDisabled')}</option>
              </select>
              <select
                aria-label={t('users:colRoles')}
                value={roleFilter}
                onChange={(e) => {
                  setUserPage(1);
                  setRoleFilter(e.target.value);
                }}
                className="h-9 rounded-sm border border-input bg-card px-2.5 text-sm text-foreground"
              >
                <option value="">{t('users:roleFilterAll')}</option>
                {assignableRoles.map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.name}
                  </option>
                ))}
              </select>
              <Button type="submit" variant="secondary" size="sm">
                {t('users:filterSubmit')}
              </Button>
            </form>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  void usersQuery.refetch();
                }}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  clearFeedback();
                  setEditingUser(null);
                  setResettingUser(null);
                  setShowCreateUser((v) => !v);
                }}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {t('users:createUser')}
              </Button>
            </div>
          </div>

          {showCreateUser && (
            <Card>
              <CardHeader>
                <CardTitle>{t('users:createUserTitle')}</CardTitle>
              </CardHeader>
              <CardContent>
                <form
                  data-testid="create-user-form"
                  onSubmit={(e) => void handleCreateUser(e)}
                  className="space-y-3"
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="create-user-username">{t('auth:username')}</Label>
                      <Input
                        id="create-user-username"
                        required
                        value={newUsername}
                        onChange={(e) => setNewUsername(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-user-displayname">{t('auth:displayName')}</Label>
                      <Input
                        id="create-user-displayname"
                        required
                        value={newDisplayName}
                        onChange={(e) => setNewDisplayName(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-user-email">{t('auth:emailOptional')}</Label>
                      <Input
                        id="create-user-email"
                        type="email"
                        value={newEmail}
                        onChange={(e) => setNewEmail(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="create-user-password">{t('users:initialPassword')}</Label>
                      <Input
                        id="create-user-password"
                        type="password"
                        required
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t('users:rolesLabel')}</Label>
                    <RoleCheckboxes
                      roles={assignableRoles}
                      selectedRoleIds={newUserRoleIds}
                      prefix="create-user"
                      onToggle={(roleId) => setNewUserRoleIds((prev) => toggleRoleSelection(prev, roleId))}
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <Button type="submit" size="sm" disabled={busy}>
                      {t('common:confirm')}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => setShowCreateUser(false)}
                    >
                      {t('common:cancel')}
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          {editingUser && (
            <Card>
              <CardHeader>
                <CardTitle>{t('users:editUserTitle', { username: editingUser.username })}</CardTitle>
              </CardHeader>
              <CardContent>
                <form
                  data-testid="edit-user-form"
                  onSubmit={(e) => void handleSaveEditUser(e)}
                  className="space-y-3"
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="edit-user-displayname">{t('auth:displayName')}</Label>
                      <Input
                        id="edit-user-displayname"
                        required
                        value={editDisplayName}
                        onChange={(e) => setEditDisplayName(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="edit-user-email">{t('auth:emailOptional')}</Label>
                      <Input
                        id="edit-user-email"
                        type="email"
                        value={editEmail}
                        onChange={(e) => setEditEmail(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t('users:rolesLabel')}</Label>
                    <RoleCheckboxes
                      roles={assignableRoles}
                      selectedRoleIds={editRoleIds}
                      prefix="edit-user"
                      onToggle={(roleId) => setEditRoleIds((prev) => toggleRoleSelection(prev, roleId))}
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <Button type="submit" size="sm" disabled={busy}>
                      {t('common:save')}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => setEditingUser(null)}
                    >
                      {t('common:cancel')}
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          {resettingUser && (
            <Card>
              <CardHeader>
                <CardTitle>
                  {t('users:resetPasswordTitle', { username: resettingUser.username })}
                </CardTitle>
                <CardDescription>{t('users:resetPasswordHint')}</CardDescription>
              </CardHeader>
              <CardContent>
                <form
                  data-testid="reset-password-form"
                  onSubmit={(e) => void handleResetPassword(e)}
                  className="space-y-3"
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="reset-new-password">{t('users:newPassword')}</Label>
                      <Input
                        id="reset-new-password"
                        type="password"
                        required
                        value={resetPasswordValue}
                        onChange={(e) => setResetPasswordValue(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="reset-confirm-password">{t('users:confirmNewPassword')}</Label>
                      <Input
                        id="reset-confirm-password"
                        type="password"
                        required
                        value={resetConfirmValue}
                        onChange={(e) => setResetConfirmValue(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button type="submit" size="sm" disabled={busy}>
                      {t('common:confirm')}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => setResettingUser(null)}
                    >
                      {t('common:cancel')}
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardContent className="p-0 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">{t('users:colUser')}</th>
                    <th className="px-4 py-2.5 font-medium">{t('users:colEmail')}</th>
                    <th className="px-4 py-2.5 font-medium">{t('users:colRoles')}</th>
                    <th className="px-4 py-2.5 font-medium">{t('users:colStatus')}</th>
                    <th className="px-4 py-2.5 font-medium text-right">{t('users:colActions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {usersQuery.isLoading ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-muted-foreground">
                        {t('common:loading')}
                      </td>
                    </tr>
                  ) : (usersQuery.data?.items.length ?? 0) === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-muted-foreground">
                        {t('common:noData')}
                      </td>
                    </tr>
                  ) : (
                    usersQuery.data?.items.map((row) => (
                      <tr key={row.id}>
                        <td className="px-4 py-3">
                          <div className="font-medium">{row.displayName}</div>
                          <div className="text-xs text-muted-foreground">{row.username}</div>
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">{row.email ?? '—'}</td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap gap-1">
                            {row.roles.map((role) => (
                              <Badge key={role.id} variant="secondary">
                                {role.name}
                              </Badge>
                            ))}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <Badge variant={row.status === 'active' ? 'success' : 'destructive'}>
                            {row.status === 'active'
                              ? t('users:statusActive')
                              : t('users:statusDisabled')}
                          </Badge>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => startEditUser(row)}
                            >
                              {t('common:edit')}
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => startResetPassword(row)}
                            >
                              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                              {t('users:resetPassword')}
                            </Button>
                            <Button
                              type="button"
                              variant={row.status === 'active' ? 'destructive' : 'secondary'}
                              size="sm"
                              disabled={busy}
                              onClick={() => void handleToggleUserStatus(row)}
                            >
                              {row.status === 'active'
                                ? t('users:disableUser')
                                : t('users:enableUser')}
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </CardContent>
          </Card>

          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {t('users:paginationInfo', {
                total: usersTotal,
                page: userPage,
                totalPages: usersTotalPages,
              })}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={userPage <= 1}
                onClick={() => setUserPage((p) => Math.max(1, p - 1))}
              >
                {t('users:prevPage')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={userPage >= usersTotalPages}
                onClick={() => setUserPage((p) => p + 1)}
              >
                {t('users:nextPage')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {tab === 'invitations' && (
        <div className="space-y-4">
          {oneTimeInvite && (
            <Alert data-testid="one-time-invite-alert" className="space-y-2 border-primary">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="font-semibold">{t('users:oneTimeInviteTitle')}</div>
                  <div className="text-xs text-muted-foreground">
                    {t('users:oneTimeInviteWarning')}
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t('common:dismiss')}
                  onClick={() => setOneTimeInvite(null)}
                  className="h-7 w-7 shrink-0 p-0"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <code className="break-all rounded-sm bg-muted px-2 py-1 text-xs">
                  {`${window.location.origin}${oneTimeInvite.inviteUrl}`}
                </code>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleCopyInviteUrl()}
                >
                  {copiedInvite ? (
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {copiedInvite ? t('users:copied') : t('users:copyInviteLink')}
                </Button>
              </div>
            </Alert>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <select
              aria-label={t('users:colStatus')}
              value={invStatusFilter}
              onChange={(e) => {
                setInvPage(1);
                setInvStatusFilter(e.target.value as InvitationStatus | '');
              }}
              className="h-9 rounded-sm border border-input bg-card px-2.5 text-sm text-foreground"
            >
              <option value="">{t('users:statusAll')}</option>
              <option value="pending">{t('users:invitationStatusPending')}</option>
              <option value="used">{t('users:invitationStatusUsed')}</option>
              <option value="revoked">{t('users:invitationStatusRevoked')}</option>
              <option value="expired">{t('users:invitationStatusExpired')}</option>
            </select>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  void invitationsQuery.refetch();
                }}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  clearFeedback();
                  setShowCreateInvite((v) => !v);
                }}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {t('users:createInvitation')}
              </Button>
            </div>
          </div>

          {showCreateInvite && (
            <Card>
              <CardHeader>
                <CardTitle>{t('users:createInvitationTitle')}</CardTitle>
              </CardHeader>
              <CardContent>
                <form
                  data-testid="create-invitation-form"
                  onSubmit={(e) => void handleCreateInvitation(e)}
                  className="space-y-3"
                >
                  <div className="space-y-1.5">
                    <Label>{t('users:rolesLabel')}</Label>
                    <RoleCheckboxes
                      roles={assignableRoles}
                      selectedRoleIds={invRoleIds}
                      prefix="create-inv"
                      onToggle={(roleId) => setInvRoleIds((prev) => toggleRoleSelection(prev, roleId))}
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="inv-expires-hours">{t('users:expiresInHours')}</Label>
                      <Input
                        id="inv-expires-hours"
                        type="number"
                        min={1}
                        max={168}
                        required
                        value={invExpiresHours}
                        onChange={(e) => setInvExpiresHours(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="inv-suggested-username">
                        {t('users:suggestedUsername')}
                      </Label>
                      <Input
                        id="inv-suggested-username"
                        value={invSuggestedUsername}
                        onChange={(e) => setInvSuggestedUsername(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="inv-email">{t('auth:emailOptional')}</Label>
                      <Input
                        id="inv-email"
                        type="email"
                        value={invEmail}
                        onChange={(e) => setInvEmail(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="inv-note">{t('users:noteOptional')}</Label>
                      <Input
                        id="inv-note"
                        value={invNote}
                        onChange={(e) => setInvNote(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button type="submit" size="sm" disabled={busy}>
                      {t('common:confirm')}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => setShowCreateInvite(false)}
                    >
                      {t('common:cancel')}
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardContent className="p-0 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">{t('users:colStatus')}</th>
                    <th className="px-4 py-2.5 font-medium">{t('users:colRoles')}</th>
                    <th className="px-4 py-2.5 font-medium">{t('users:suggestedUsername')}</th>
                    <th className="px-4 py-2.5 font-medium">{t('users:colNote')}</th>
                    <th className="px-4 py-2.5 font-medium">{t('users:colExpiresAt')}</th>
                    <th className="px-4 py-2.5 font-medium">{t('users:colUsedBy')}</th>
                    <th className="px-4 py-2.5 font-medium text-right">{t('users:colActions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {invitationsQuery.isLoading ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-6 text-center text-muted-foreground">
                        {t('common:loading')}
                      </td>
                    </tr>
                  ) : (invitationsQuery.data?.items.length ?? 0) === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-6 text-center text-muted-foreground">
                        {t('common:noData')}
                      </td>
                    </tr>
                  ) : (
                    invitationsQuery.data?.items.map((row) => (
                      <tr key={row.id}>
                        <td className="px-4 py-3">
                          <InvitationStatusBadge status={row.status} />
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap gap-1">
                            {row.roles.map((role) => (
                              <Badge key={role.id} variant="secondary">
                                {role.name}
                              </Badge>
                            ))}
                          </div>
                        </td>
                        <td className="px-4 py-3">{row.suggestedUsername ?? '—'}</td>
                        <td className="px-4 py-3 text-muted-foreground">{row.note ?? '—'}</td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">
                          {new Date(row.expiresAt).toLocaleString()}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">
                          {row.usedByUsername ?? '—'}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {row.status === 'pending' && (
                            <Button
                              type="button"
                              variant="destructive"
                              size="sm"
                              disabled={busy}
                              onClick={() => void handleRevokeInvitation(row.id)}
                            >
                              {t('users:revokeInvitation')}
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </CardContent>
          </Card>

          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {t('users:paginationInfo', {
                total: invTotal,
                page: invPage,
                totalPages: invTotalPages,
              })}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={invPage <= 1}
                onClick={() => setInvPage((p) => Math.max(1, p - 1))}
              >
                {t('users:prevPage')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={invPage >= invTotalPages}
                onClick={() => setInvPage((p) => p + 1)}
              >
                {t('users:nextPage')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
