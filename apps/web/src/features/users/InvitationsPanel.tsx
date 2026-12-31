import type {
  AuthUserRole,
  CreateInvitationResponse,
  InvitationStatus,
} from '@abi/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Plus, RefreshCw, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from '@/components/ui';
import {
  RoleCheckboxes,
  USERS_PAGE_SIZE,
  formatApiError,
  toggleRoleSelection,
} from './user-form-helpers';
import {
  INVITATIONS_QUERY_KEY,
  createInvitation,
  fetchInvitations,
  revokeInvitation,
} from './users-api';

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

export interface InvitationsPanelProps {
  readonly assignableRoles: readonly AuthUserRole[];
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onFeedback: (feedback: { kind: 'success' | 'error'; message: string } | null) => void;
}

export function InvitationsPanel({
  assignableRoles,
  busy,
  onBusyChange,
  onFeedback,
}: InvitationsPanelProps) {
  const { t } = useTranslation(['users', 'common', 'auth']);
  const queryClient = useQueryClient();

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

  const invitationsQuery = useQuery({
    queryKey: [...INVITATIONS_QUERY_KEY, { status: invStatusFilter, page: invPage }],
    queryFn: ({ signal }) =>
      fetchInvitations({ status: invStatusFilter, page: invPage, pageSize: USERS_PAGE_SIZE }, signal),
  });

  async function handleCreateInvitation(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    onFeedback(null);
    if (invRoleIds.length === 0) {
      onFeedback({ kind: 'error', message: t('users:rolesRequired') });
      return;
    }
    onBusyChange(true);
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
      onFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      onBusyChange(false);
    }
  }

  async function handleRevokeInvitation(invitationId: string): Promise<void> {
    onFeedback(null);
    onBusyChange(true);
    try {
      await revokeInvitation(invitationId);
      onFeedback({ kind: 'success', message: t('users:invitationRevoked') });
      await queryClient.invalidateQueries({ queryKey: INVITATIONS_QUERY_KEY });
    } catch (error) {
      onFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      onBusyChange(false);
    }
  }

  async function handleCopyInviteUrl(): Promise<void> {
    if (!oneTimeInvite) return;
    const absoluteUrl = `${window.location.origin}${oneTimeInvite.inviteUrl}`;
    try {
      await navigator.clipboard.writeText(absoluteUrl);
      setCopiedInvite(true);
    } catch {
      onFeedback({ kind: 'error', message: t('users:copyFailed') });
    }
  }

  const invTotal = invitationsQuery.data?.total ?? 0;
  const invTotalPages = Math.max(1, Math.ceil(invTotal / USERS_PAGE_SIZE));

  return (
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
              onFeedback(null);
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
  );
}
