import type { FunctionPermission, PermissionCatalogItem, RoleSummary } from '@abi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock, Plus, ShieldCheck, Trash2, Users } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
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
  Separator,
} from '@/components/ui';
import { syncAuthAndCapabilities } from '@/features/auth/auth-api';
import { cn } from '@/lib/cn';
import { ApiClientError } from '@/lib/http';
import { useUiStore } from '@/stores/ui-store';
import {
  PERMISSIONS_CATALOG_QUERY_KEY,
  ROLES_QUERY_KEY,
  createRole,
  deleteRole,
  fetchPermissionsCatalog,
  fetchRoleMembers,
  fetchRoles,
  replaceRoleMembers,
  replaceRolePermissions,
  roleMembersQueryKey,
  updateRole,
} from './roles-api';

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

interface PermissionChecklistProps {
  readonly catalog: readonly PermissionCatalogItem[];
  readonly selected: readonly FunctionPermission[];
  readonly disabled?: boolean;
  readonly onToggle: (code: FunctionPermission) => void;
  readonly idPrefix: string;
}

function PermissionChecklist({
  catalog,
  selected,
  disabled,
  onToggle,
  idPrefix,
}: PermissionChecklistProps) {
  const { t } = useTranslation(['settings']);
  const selectedSet = new Set<FunctionPermission>(selected);
  const governance = catalog.filter((item) => item.category === 'governance');
  const product = catalog.filter((item) => item.category === 'product');

  const renderGroup = (title: string, items: readonly PermissionCatalogItem[]) => (
    <div className="space-y-2">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h4>
      <div className="grid gap-2 sm:grid-cols-2">
        {items.map((item) => {
          const inputId = `${idPrefix}-${item.code}`;
          const checked = selectedSet.has(item.code);
          return (
            <label
              key={item.code}
              htmlFor={inputId}
              className={cn(
                'flex items-start gap-2.5 rounded-sm border border-border p-2.5 text-sm',
                disabled ? 'cursor-not-allowed bg-muted/40 opacity-80' : 'cursor-pointer hover:bg-accent/40',
              )}
            >
              <input
                id={inputId}
                type="checkbox"
                className="mt-0.5 h-4 w-4"
                checked={checked}
                disabled={disabled}
                onChange={() => onToggle(item.code)}
              />
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-foreground">{item.label}</span>
                <span className="block font-mono text-xs text-muted-foreground">{item.code}</span>
                <span className="block text-xs text-muted-foreground">{item.description}</span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );

  return (
    <div className="space-y-4">
      {renderGroup(t('settings:permissionsCategoryGovernance'), governance)}
      {renderGroup(t('settings:permissionsCategoryProduct'), product)}
    </div>
  );
}

export function RolesManagementPage() {
  const { t } = useTranslation(['common', 'settings', 'users']);
  const locale = useUiStore((state) => state.locale);
  const queryClient = useQueryClient();

  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  // Create form state
  const [newCode, setNewCode] = useState('');
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newPermissions, setNewPermissions] = useState<FunctionPermission[]>(['page.view']);

  // Edit form state for selected role
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editPermissions, setEditPermissions] = useState<FunctionPermission[]>([]);
  const [editMemberIds, setEditMemberIds] = useState<string[]>([]);

  const rolesQuery = useQuery({
    queryKey: ROLES_QUERY_KEY,
    queryFn: ({ signal }) => fetchRoles(signal),
    retry: false,
  });

  const permissionsQuery = useQuery({
    queryKey: [...PERMISSIONS_CATALOG_QUERY_KEY, locale],
    queryFn: ({ signal }) => fetchPermissionsCatalog(signal),
    retry: false,
  });

  const roles: RoleSummary[] = rolesQuery.data?.items ?? [];
  const activeRole = roles.find((r) => r.id === selectedRoleId) ?? roles[0] ?? null;
  const activeRoleId = creating ? null : (activeRole?.id ?? null);

  const membersQuery = useQuery({
    queryKey: activeRoleId ? roleMembersQueryKey(activeRoleId) : ['roles', 'none', 'members'],
    queryFn: ({ signal }) => fetchRoleMembers(activeRoleId!, signal),
    enabled: activeRoleId !== null,
    retry: false,
  });

  useEffect(() => {
    if (!creating && !selectedRoleId && roles.length > 0 && roles[0]) {
      setSelectedRoleId(roles[0].id);
    }
  }, [creating, selectedRoleId, roles]);

  useEffect(() => {
    if (activeRole) {
      setEditName(activeRole.name);
      setEditDescription(activeRole.description);
      setEditPermissions([...activeRole.permissions]);
      setConfirmingDelete(false);
    }
  }, [activeRole]);

  useEffect(() => {
    if (membersQuery.data) {
      setEditMemberIds(membersQuery.data.members.map((m) => m.userId));
    }
  }, [membersQuery.data]);

  const createRoleMutation = useMutation({
    mutationFn: createRole,
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: ROLES_QUERY_KEY });
      setCreating(false);
      setSelectedRoleId(created.id);
      setNewCode('');
      setNewName('');
      setNewDescription('');
      setNewPermissions(['page.view']);
      setFeedback({ kind: 'success', text: t('settings:roleCreated') });
    },
    onError: (err) => {
      setFeedback({ kind: 'error', text: extractErrorMessage(err) });
    },
  });

  const updateMetadataMutation = useMutation({
    mutationFn: ({ roleId, name, description }: { roleId: string; name: string; description: string }) =>
      updateRole(roleId, { name, description }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ROLES_QUERY_KEY });
      setFeedback({ kind: 'success', text: t('settings:roleUpdated') });
    },
    onError: (err) => {
      setFeedback({ kind: 'error', text: extractErrorMessage(err) });
    },
  });

  const replacePermissionsMutation = useMutation({
    mutationFn: ({ roleId, permissions }: { roleId: string; permissions: FunctionPermission[] }) =>
      replaceRolePermissions(roleId, { permissions }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ROLES_QUERY_KEY });
      await syncAuthAndCapabilities(queryClient);
      setFeedback({ kind: 'success', text: t('settings:permissionsSaved') });
    },
    onError: (err) => {
      setFeedback({ kind: 'error', text: extractErrorMessage(err) });
    },
  });

  const replaceMembersMutation = useMutation({
    mutationFn: ({ roleId, userIds }: { roleId: string; userIds: string[] }) =>
      replaceRoleMembers(roleId, { userIds }),
    onSuccess: async (updated) => {
      queryClient.setQueryData(roleMembersQueryKey(updated.roleId), updated);
      await queryClient.invalidateQueries({ queryKey: ROLES_QUERY_KEY });
      await syncAuthAndCapabilities(queryClient);
      setFeedback({ kind: 'success', text: t('settings:membersSaved') });
    },
    onError: (err) => {
      setFeedback({ kind: 'error', text: extractErrorMessage(err) });
    },
  });

  const deleteRoleMutation = useMutation({
    mutationFn: deleteRole,
    onSuccess: async () => {
      setConfirmingDelete(false);
      setSelectedRoleId(null);
      await queryClient.invalidateQueries({ queryKey: ROLES_QUERY_KEY });
      await syncAuthAndCapabilities(queryClient);
      setFeedback({ kind: 'success', text: t('settings:roleDeleted') });
    },
    onError: (err) => {
      setFeedback({ kind: 'error', text: extractErrorMessage(err) });
    },
  });

  function togglePermissionInList(
    list: FunctionPermission[],
    setter: (next: FunctionPermission[]) => void,
    code: FunctionPermission,
  ) {
    if (list.includes(code)) {
      setter(list.filter((item) => item !== code));
    } else {
      setter([...list, code]);
    }
  }

  function toggleMemberId(userId: string) {
    setEditMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  }

  function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFeedback(null);
    createRoleMutation.mutate({
      code: newCode.trim(),
      name: newName.trim(),
      description: newDescription.trim(),
      permissions: newPermissions,
    });
  }

  const catalog = permissionsQuery.data?.items ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-lg font-semibold">{t('settings:rolesTitle')}</h3>
          <p className="text-sm text-muted-foreground">{t('settings:rolesDescription')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          onClick={() => {
            setCreating(true);
            setFeedback(null);
          }}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          {t('settings:createRole')}
        </Button>
      </div>

      {feedback && (
        <Alert variant={feedback.kind === 'error' ? 'destructive' : 'default'}>
          {feedback.text}
        </Alert>
      )}

      {rolesQuery.isError && (
        <Alert variant="destructive">{extractErrorMessage(rolesQuery.error)}</Alert>
      )}

      <div className="grid gap-4 lg:grid-cols-[280px_1fr]">
        <Card className="h-fit">
          <CardContent className="divide-y divide-split p-2">
            {rolesQuery.isPending && (
              <p className="p-3 text-sm text-muted-foreground">{t('common:loading')}</p>
            )}
            {roles.map((role) => {
              const isSelected = !creating && activeRole?.id === role.id;
              return (
                <button
                  key={role.id}
                  type="button"
                  onClick={() => {
                    setCreating(false);
                    setSelectedRoleId(role.id);
                    setFeedback(null);
                  }}
                  className={cn(
                    'flex w-full flex-col gap-1 rounded-sm px-3 py-2.5 text-left transition-colors',
                    isSelected ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium">{role.name}</span>
                    <Badge variant={role.isBuiltin ? 'secondary' : 'outline'}>
                      {role.isBuiltin ? t('settings:builtinBadge') : t('settings:customBadge')}
                    </Badge>
                  </div>
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span className="font-mono">{role.code}</span>
                    <span>
                      {t('settings:permissionCount', { count: role.permissions.length })} ·{' '}
                      {t('settings:memberCount', { count: role.memberCount })}
                    </span>
                  </div>
                </button>
              );
            })}
          </CardContent>
        </Card>

        {creating ? (
          <Card>
            <CardHeader>
              <CardTitle>{t('settings:createRoleTitle')}</CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleCreateSubmit} className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="create-role-code">{t('settings:roleCode')}</Label>
                    <Input
                      id="create-role-code"
                      value={newCode}
                      onChange={(e) => setNewCode(e.target.value)}
                      placeholder="analyst_sql"
                      required
                    />
                    <p className="text-xs text-muted-foreground">{t('settings:roleCodeHint')}</p>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="create-role-name">{t('settings:roleName')}</Label>
                    <Input
                      id="create-role-name"
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      required
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="create-role-desc">{t('settings:roleDescription')}</Label>
                  <Input
                    id="create-role-desc"
                    value={newDescription}
                    onChange={(e) => setNewDescription(e.target.value)}
                  />
                </div>

                <Separator />

                <div className="space-y-2">
                  <h4 className="text-sm font-medium">{t('settings:permissionsSection')}</h4>
                  <PermissionChecklist
                    catalog={catalog}
                    selected={newPermissions}
                    onToggle={(code) =>
                      togglePermissionInList(newPermissions, setNewPermissions, code)
                    }
                    idPrefix="create-perm"
                  />
                </div>

                <div className="flex items-center gap-2">
                  <Button type="submit" disabled={createRoleMutation.isPending}>
                    {t('common:create')}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setCreating(false);
                      setFeedback(null);
                    }}
                  >
                    {t('common:cancel')}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        ) : activeRole ? (
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {activeRole.isBuiltin ? (
                    <Lock className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  ) : (
                    <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
                  )}
                  <CardTitle>{activeRole.name}</CardTitle>
                  <Badge variant={activeRole.isBuiltin ? 'secondary' : 'outline'}>
                    {activeRole.isBuiltin ? t('settings:builtinBadge') : t('settings:customBadge')}
                  </Badge>
                </div>

                {!activeRole.isBuiltin && (
                  <div>
                    {confirmingDelete ? (
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          disabled={deleteRoleMutation.isPending}
                          onClick={() => deleteRoleMutation.mutate(activeRole.id)}
                        >
                          {t('common:confirm')}
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => setConfirmingDelete(false)}
                        >
                          {t('common:cancel')}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        onClick={() => setConfirmingDelete(true)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        {t('settings:deleteRole')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
              <CardDescription className="font-mono">{activeRole.code}</CardDescription>
              {confirmingDelete && !activeRole.isBuiltin && (
                <Alert variant="destructive">
                  {t('settings:deleteRoleConfirm', { name: activeRole.name })}
                </Alert>
              )}
              {activeRole.isBuiltin && (
                <Alert>{t('settings:builtinImmutableNote')}</Alert>
              )}
            </CardHeader>

            <CardContent className="space-y-6">
              {/* Metadata section */}
              <section className="space-y-3">
                <h4 className="text-sm font-semibold">{t('settings:roleMetadataSection')}</h4>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-role-name">{t('settings:roleName')}</Label>
                    <Input
                      id="edit-role-name"
                      value={editName}
                      disabled={activeRole.isBuiltin}
                      onChange={(e) => setEditName(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="edit-role-desc">{t('settings:roleDescription')}</Label>
                    <Input
                      id="edit-role-desc"
                      value={editDescription}
                      disabled={activeRole.isBuiltin}
                      onChange={(e) => setEditDescription(e.target.value)}
                    />
                  </div>
                </div>
                {!activeRole.isBuiltin && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={updateMetadataMutation.isPending}
                    onClick={() => {
                      setFeedback(null);
                      updateMetadataMutation.mutate({
                        roleId: activeRole.id,
                        name: editName.trim(),
                        description: editDescription.trim(),
                      });
                    }}
                  >
                    {t('settings:saveMetadata')}
                  </Button>
                )}
              </section>

              <Separator />

              {/* Permissions section */}
              <section className="space-y-3">
                <h4 className="text-sm font-semibold">{t('settings:permissionsSection')}</h4>
                <PermissionChecklist
                  catalog={catalog}
                  selected={editPermissions}
                  disabled={activeRole.isBuiltin}
                  onToggle={(code) =>
                    togglePermissionInList(editPermissions, setEditPermissions, code)
                  }
                  idPrefix="edit-perm"
                />
                {!activeRole.isBuiltin && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={replacePermissionsMutation.isPending}
                    onClick={() => {
                      setFeedback(null);
                      replacePermissionsMutation.mutate({
                        roleId: activeRole.id,
                        permissions: editPermissions,
                      });
                    }}
                  >
                    {t('settings:savePermissions')}
                  </Button>
                )}
              </section>

              <Separator />

              {/* Members section */}
              <section className="space-y-3">
                <div className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  <h4 className="text-sm font-semibold">{t('settings:membersSection')}</h4>
                </div>

                {membersQuery.isPending && (
                  <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
                )}

                {membersQuery.data && membersQuery.data.assignableUsers.length === 0 && (
                  <p className="text-sm text-muted-foreground">{t('settings:membersEmpty')}</p>
                )}

                {membersQuery.data && membersQuery.data.assignableUsers.length > 0 && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {membersQuery.data.assignableUsers.map((candidate) => {
                      const checked = editMemberIds.includes(candidate.userId);
                      const checkboxId = `role-member-${candidate.userId}`;
                      return (
                        <label
                          key={candidate.userId}
                          htmlFor={checkboxId}
                          className="flex cursor-pointer items-center justify-between gap-2 rounded-sm border border-border px-3 py-2 text-sm hover:bg-accent/40"
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <input
                              id={checkboxId}
                              type="checkbox"
                              className="h-4 w-4"
                              checked={checked}
                              onChange={() => toggleMemberId(candidate.userId)}
                            />
                            <span className="truncate font-medium">{candidate.displayName}</span>
                            <span className="truncate font-mono text-xs text-muted-foreground">
                              @{candidate.username}
                            </span>
                          </span>
                          <Badge
                            variant={candidate.status === 'active' ? 'success' : 'secondary'}
                          >
                            {candidate.status === 'active'
                              ? t('users:statusActive')
                              : t('users:statusDisabled')}
                          </Badge>
                        </label>
                      );
                    })}
                  </div>
                )}

                <Button
                  type="button"
                  size="sm"
                  disabled={replaceMembersMutation.isPending || membersQuery.isPending}
                  onClick={() => {
                    setFeedback(null);
                    replaceMembersMutation.mutate({
                      roleId: activeRole.id,
                      userIds: editMemberIds,
                    });
                  }}
                >
                  {t('settings:saveMembers')}
                </Button>
              </section>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardContent className="p-6 text-sm text-muted-foreground">
              {t('settings:selectRoleHint')}
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
