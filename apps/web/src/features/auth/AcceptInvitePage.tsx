import { formatPasswordViolationMessage, validatePasswordAgainstPolicy } from '@abi/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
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
} from '@/components/ui';
import { usePasswordPolicy } from '@/features/settings';
import { acceptInvitation, previewInvitation } from '@/features/users/users-api';
import { getActiveLocale } from '@/i18n';
import { ApiClientError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { broadcastAuthIdentityChanged } from '@/stores/auth-sync';

export function AcceptInvitePage() {
  const { t } = useTranslation(['auth', 'common', 'users']);
  const { token } = useParams({ from: '/invite/$token' });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const passwordPolicy = usePasswordPolicy();

  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<string[]>([]);
  const [prefilled, setPrefilled] = useState(false);

  const previewQuery = useQuery({
    queryKey: ['invitation-preview', token],
    queryFn: ({ signal }) => previewInvitation(token, signal),
    retry: false,
  });

  useEffect(() => {
    setPrefilled(false);
    setUsername('');
    setDisplayName('');
    setPassword('');
    setConfirmPassword('');
    setErrorMessage(null);
    setFieldErrors([]);
  }, [token]);

  useEffect(() => {
    if (previewQuery.data?.valid && !prefilled) {
      if (previewQuery.data.suggestedUsername) {
        setUsername(previewQuery.data.suggestedUsername);
      }
      setPrefilled(true);
    }
  }, [previewQuery.data, prefilled]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrorMessage(null);
    setFieldErrors([]);

    if (password !== confirmPassword) {
      setErrorMessage(t('auth:passwordMismatch'));
      return;
    }

    const violations = validatePasswordAgainstPolicy(password, passwordPolicy, {
      username: username.trim(),
    });
    if (violations.length > 0) {
      const currentLocale = getActiveLocale();
      const messages = violations.map((v) => formatPasswordViolationMessage(currentLocale, v));
      setErrorMessage(messages[0]!);
      setFieldErrors(messages.slice(1));
      return;
    }

    setSubmitting(true);
    try {
      const result = await acceptInvitation(token, {
        username: username.trim(),
        displayName: displayName.trim(),
        password,
      });
      // Atomically clears any prior user's cache and bumps sessionGeneration
      useAuthStore.getState().applyAuthSession(result, queryClient);
      broadcastAuthIdentityChanged('login', result.user.id, result.sessionId);
      setPassword('');
      setConfirmPassword('');
      await navigate({ to: '/', replace: true });
    } catch (error) {
      if (error instanceof ApiClientError) {
        if (error.errors && error.errors.length > 0) {
          setErrorMessage(
            `${error.message}: ${error.errors.map((e) => e.message).join('; ')}`,
          );
        } else {
          setErrorMessage(error.message);
        }
      } else {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (previewQuery.isLoading) {
    return (
      <Card className="w-full max-w-md">
        <CardContent className="py-8 text-center text-sm text-muted-foreground">
          {t('auth:inviteChecking')}
        </CardContent>
      </Card>
    );
  }

  if (previewQuery.isError || !previewQuery.data || !previewQuery.data.valid) {
    const status = previewQuery.data?.status;
    return (
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>{t('auth:inviteInvalidTitle')}</CardTitle>
          <CardDescription>
            {previewQuery.isError
              ? previewQuery.error instanceof ApiClientError
                ? previewQuery.error.message
                : t('auth:inviteInvalidDescription')
              : status === 'used'
                ? t('users:invitationStatusUsed')
                : status === 'revoked'
                  ? t('users:invitationStatusRevoked')
                  : status === 'expired'
                    ? t('users:invitationStatusExpired')
                    : t('auth:inviteInvalidDescription')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild variant="secondary" size="sm">
            <Link to="/login">{t('auth:goToLogin')}</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  const preview = previewQuery.data;

  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle>{t('auth:inviteTitle')}</CardTitle>
        <CardDescription>{t('auth:inviteDescription')}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="rounded-sm border border-border bg-muted/30 p-3 text-xs space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-muted-foreground">{t('auth:inviteRolesLabel')}:</span>
            {preview.roles.map((role) => (
              <Badge key={role.id} variant="secondary">
                {role.name}
              </Badge>
            ))}
          </div>
          {preview.note && (
            <div>
              <span className="text-muted-foreground">{t('auth:inviteNoteLabel')}: </span>
              <span>{preview.note}</span>
            </div>
          )}
          <div className="text-muted-foreground">
            {t('auth:inviteExpiresAt', {
              time: new Date(preview.expiresAt).toLocaleString(),
            })}
          </div>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          {errorMessage && (
            <Alert variant="destructive">
              <div>{errorMessage}</div>
              {fieldErrors.length > 0 && (
                <ul className="mt-1 list-disc pl-4 text-xs">
                  {fieldErrors.map((msg, idx) => (
                    <li key={idx}>{msg}</li>
                  ))}
                </ul>
              )}
            </Alert>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="invite-username">{t('auth:username')}</Label>
            <Input
              id="invite-username"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="invite-display-name">{t('auth:displayName')}</Label>
            <Input
              id="invite-display-name"
              required
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="invite-password">{t('auth:password')}</Label>
            <Input
              id="invite-password"
              type="password"
              autoComplete="new-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="invite-confirm-password">{t('auth:confirmPassword')}</Label>
            <Input
              id="invite-confirm-password"
              type="password"
              autoComplete="new-password"
              required
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          </div>

          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? t('auth:inviteSubmitting') : t('auth:inviteSubmit')}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
