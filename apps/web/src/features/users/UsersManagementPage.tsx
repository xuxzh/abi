import type { UserStatus, UserSummary } from '@abi/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Plus, RefreshCw, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Badge, Button, Card, CardContent, Input } from '@/components/ui';
import { usePasswordPolicy } from '@/features/settings';
import { InvitationsPanel } from './InvitationsPanel';
import { CreateUserCard, EditUserCard, ResetUserPasswordCard } from './UserActionPanels';
import { USERS_PAGE_SIZE, formatApiError } from './user-form-helpers';
import {
  ASSIGNABLE_ROLES_QUERY_KEY,
  USERS_QUERY_KEY,
  fetchAssignableRoles,
  fetchUsers,
  updateUserStatus,
} from './users-api';

type ActiveTab = 'users' | 'invitations';

export function UsersManagementPage() {
  const { t } = useTranslation(['users', 'common', 'auth']);
  const queryClient = useQueryClient();
  const passwordPolicy = usePasswordPolicy();

  const [tab, setTab] = useState<ActiveTab>('users');
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);

  // User filters & pagination
  const [keywordInput, setKeywordInput] = useState('');
  const [appliedKeyword, setAppliedKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState<UserStatus | ''>('');
  const [roleFilter, setRoleFilter] = useState('');
  const [userPage, setUserPage] = useState(1);

  // Active user action panel
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [editingUser, setEditingUser] = useState<UserSummary | null>(null);
  const [resettingUser, setResettingUser] = useState<UserSummary | null>(null);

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
          pageSize: USERS_PAGE_SIZE,
        },
        signal,
      ),
  });

  function clearFeedback(): void {
    setFeedback(null);
  }

  function handleUserFilterSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setUserPage(1);
    setAppliedKeyword(keywordInput.trim());
  }

  async function refreshUsers(): Promise<void> {
    await queryClient.invalidateQueries({ queryKey: USERS_QUERY_KEY });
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
      await refreshUsers();
    } catch (error) {
      setFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      setBusy(false);
    }
  }

  const usersTotal = usersQuery.data?.total ?? 0;
  const usersTotalPages = Math.max(1, Math.ceil(usersTotal / USERS_PAGE_SIZE));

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
            <CreateUserCard
              assignableRoles={assignableRoles}
              passwordPolicy={passwordPolicy}
              busy={busy}
              onBusyChange={setBusy}
              onFeedback={setFeedback}
              onCreated={async () => {
                setShowCreateUser(false);
                await refreshUsers();
              }}
              onCancel={() => setShowCreateUser(false)}
            />
          )}

          {editingUser && (
            <EditUserCard
              key={editingUser.id}
              user={editingUser}
              assignableRoles={assignableRoles}
              busy={busy}
              onBusyChange={setBusy}
              onFeedback={setFeedback}
              onSaved={async () => {
                setEditingUser(null);
                await refreshUsers();
              }}
              onCancel={() => setEditingUser(null)}
            />
          )}

          {resettingUser && (
            <ResetUserPasswordCard
              key={resettingUser.id}
              user={resettingUser}
              passwordPolicy={passwordPolicy}
              busy={busy}
              onBusyChange={setBusy}
              onFeedback={setFeedback}
              onReset={async () => {
                setResettingUser(null);
                await refreshUsers();
              }}
              onCancel={() => setResettingUser(null)}
            />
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
                              onClick={() => {
                                clearFeedback();
                                setShowCreateUser(false);
                                setResettingUser(null);
                                setEditingUser(row);
                              }}
                            >
                              {t('common:edit')}
                            </Button>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => {
                                clearFeedback();
                                setShowCreateUser(false);
                                setEditingUser(null);
                                setResettingUser(row);
                              }}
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
        <InvitationsPanel
          assignableRoles={assignableRoles}
          busy={busy}
          onBusyChange={setBusy}
          onFeedback={setFeedback}
        />
      )}
    </div>
  );
}
