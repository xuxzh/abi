import {
  formatPasswordViolationMessage,
  validatePasswordAgainstPolicy,
  type AuthUserRole,
  type PasswordPolicy,
  type UserSummary,
} from '@abi/shared';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input, Label } from '@/components/ui';
import { getActiveLocale } from '@/i18n';
import { RoleCheckboxes, formatApiError, toggleRoleSelection } from './user-form-helpers';
import { createUser, resetUserPassword, updateUser } from './users-api';

function validatePasswordClientSide(
  password: string,
  username: string,
  policy: PasswordPolicy,
): string | null {
  const violations = validatePasswordAgainstPolicy(password, policy, { username });
  if (violations.length === 0) {
    return null;
  }
  const currentLocale = getActiveLocale();
  return violations.map((v) => formatPasswordViolationMessage(currentLocale, v)).join('; ');
}

export function CreateUserCard({
  assignableRoles,
  passwordPolicy,
  busy,
  onBusyChange,
  onFeedback,
  onCreated,
  onCancel,
}: {
  readonly assignableRoles: readonly AuthUserRole[];
  readonly passwordPolicy: PasswordPolicy;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onFeedback: (feedback: { kind: 'success' | 'error'; message: string } | null) => void;
  readonly onCreated: () => Promise<void>;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation(['users', 'common', 'auth']);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [roleIds, setRoleIds] = useState<string[]>([]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    onFeedback(null);
    if (roleIds.length === 0) {
      onFeedback({ kind: 'error', message: t('users:rolesRequired') });
      return;
    }
    const passwordError = validatePasswordClientSide(password, username.trim(), passwordPolicy);
    if (passwordError) {
      onFeedback({ kind: 'error', message: passwordError });
      return;
    }
    onBusyChange(true);
    try {
      await createUser({
        username: username.trim(),
        displayName: displayName.trim(),
        email: email.trim() || null,
        password,
        roleIds,
      });
      onFeedback({ kind: 'success', message: t('users:userCreated') });
      await onCreated();
    } catch (error) {
      onFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      onBusyChange(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('users:createUserTitle')}</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          data-testid="create-user-form"
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-3"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="create-user-username">{t('auth:username')}</Label>
              <Input
                id="create-user-username"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="create-user-displayname">{t('auth:displayName')}</Label>
              <Input
                id="create-user-displayname"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="create-user-email">{t('auth:emailOptional')}</Label>
              <Input
                id="create-user-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="create-user-password">{t('users:initialPassword')}</Label>
              <Input
                id="create-user-password"
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>{t('users:rolesLabel')}</Label>
            <RoleCheckboxes
              roles={assignableRoles}
              selectedRoleIds={roleIds}
              prefix="create-user"
              onToggle={(roleId) => setRoleIds((prev) => toggleRoleSelection(prev, roleId))}
            />
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              {t('common:confirm')}
            </Button>
            <Button type="button" variant="secondary" size="sm" onClick={onCancel}>
              {t('common:cancel')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

export function EditUserCard({
  user,
  assignableRoles,
  busy,
  onBusyChange,
  onFeedback,
  onSaved,
  onCancel,
}: {
  readonly user: UserSummary;
  readonly assignableRoles: readonly AuthUserRole[];
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onFeedback: (feedback: { kind: 'success' | 'error'; message: string } | null) => void;
  readonly onSaved: () => Promise<void>;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation(['users', 'common', 'auth']);
  const [displayName, setDisplayName] = useState(user.displayName);
  const [email, setEmail] = useState(user.email ?? '');
  const [roleIds, setRoleIds] = useState<string[]>(() => user.roles.map((r) => r.id));

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    onFeedback(null);
    if (roleIds.length === 0) {
      onFeedback({ kind: 'error', message: t('users:rolesRequired') });
      return;
    }
    onBusyChange(true);
    try {
      await updateUser(user.id, {
        displayName: displayName.trim(),
        email: email.trim() || null,
        roleIds,
      });
      onFeedback({ kind: 'success', message: t('users:userUpdated') });
      await onSaved();
    } catch (error) {
      onFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      onBusyChange(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('users:editUserTitle', { username: user.username })}</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          data-testid="edit-user-form"
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-3"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="edit-user-displayname">{t('auth:displayName')}</Label>
              <Input
                id="edit-user-displayname"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="edit-user-email">{t('auth:emailOptional')}</Label>
              <Input
                id="edit-user-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>{t('users:rolesLabel')}</Label>
            <RoleCheckboxes
              roles={assignableRoles}
              selectedRoleIds={roleIds}
              prefix="edit-user"
              onToggle={(roleId) => setRoleIds((prev) => toggleRoleSelection(prev, roleId))}
            />
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              {t('common:save')}
            </Button>
            <Button type="button" variant="secondary" size="sm" onClick={onCancel}>
              {t('common:cancel')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

export function ResetUserPasswordCard({
  user,
  passwordPolicy,
  busy,
  onBusyChange,
  onFeedback,
  onReset,
  onCancel,
}: {
  readonly user: UserSummary;
  readonly passwordPolicy: PasswordPolicy;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onFeedback: (feedback: { kind: 'success' | 'error'; message: string } | null) => void;
  readonly onReset: () => Promise<void>;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation(['users', 'common', 'auth']);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    onFeedback(null);
    if (newPassword !== confirmPassword) {
      onFeedback({ kind: 'error', message: t('auth:passwordMismatch') });
      return;
    }
    const passwordError = validatePasswordClientSide(newPassword, user.username, passwordPolicy);
    if (passwordError) {
      onFeedback({ kind: 'error', message: passwordError });
      return;
    }
    onBusyChange(true);
    try {
      const result = await resetUserPassword(user.id, newPassword);
      onFeedback({
        kind: 'success',
        message: t('users:passwordResetSuccess', { count: result.revokedSessionCount }),
      });
      await onReset();
    } catch (error) {
      onFeedback({ kind: 'error', message: formatApiError(error) });
    } finally {
      onBusyChange(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('users:resetPasswordTitle', { username: user.username })}</CardTitle>
        <CardDescription>{t('users:resetPasswordHint')}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          data-testid="reset-password-form"
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-3"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="reset-new-password">{t('users:newPassword')}</Label>
              <Input
                id="reset-new-password"
                type="password"
                required
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="reset-confirm-password">{t('users:confirmNewPassword')}</Label>
              <Input
                id="reset-confirm-password"
                type="password"
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              {t('common:confirm')}
            </Button>
            <Button type="button" variant="secondary" size="sm" onClick={onCancel}>
              {t('common:cancel')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
