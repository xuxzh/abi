import { formatPasswordViolationMessage, validatePasswordAgainstPolicy } from '@abi/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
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
import { getActiveLocale } from '@/i18n';
import { ApiClientError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { broadcastAuthIdentityChanged } from '@/stores/auth-sync';
import { submitBootstrap } from './auth-api';

export function SetupPage() {
  const { t } = useTranslation(['auth', 'common']);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const passwordPolicy = usePasswordPolicy();

  const [bootstrapToken, setBootstrapToken] = useState('');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<string[]>([]);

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
      const result = await submitBootstrap({
        bootstrapToken: bootstrapToken.trim(),
        username: username.trim(),
        displayName: displayName.trim(),
        email: email.trim() === '' ? null : email.trim(),
        password,
      });
      useAuthStore.getState().applyAuthSession(result, queryClient);
      broadcastAuthIdentityChanged('login', result.user.id, result.sessionId);
      setBootstrapToken('');
      setPassword('');
      setConfirmPassword('');
      await navigate({ to: '/', replace: true });
    } catch (error) {
      if (error instanceof ApiClientError) {
        setErrorMessage(error.message);
        if (error.errors && error.errors.length > 0) {
          setFieldErrors(error.errors.map((e) => e.message));
        }
      } else {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle>{t('auth:bootstrapTitle')}</CardTitle>
        <CardDescription>{t('auth:bootstrapDescription')}</CardDescription>
      </CardHeader>

      <CardContent>
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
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
            <Label htmlFor="setup-bootstrap-token">{t('auth:bootstrapToken')}</Label>
            <Input
              id="setup-bootstrap-token"
              type="password"
              autoComplete="off"
              required
              placeholder={t('auth:bootstrapTokenPlaceholder')}
              value={bootstrapToken}
              onChange={(e) => setBootstrapToken(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="setup-username">{t('auth:username')}</Label>
            <Input
              id="setup-username"
              type="text"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="setup-display-name">{t('auth:displayName')}</Label>
            <Input
              id="setup-display-name"
              type="text"
              required
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="setup-email">{t('auth:emailOptional')}</Label>
            <Input
              id="setup-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="setup-password">{t('auth:password')}</Label>
            <Input
              id="setup-password"
              type="password"
              autoComplete="new-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="setup-confirm-password">{t('auth:confirmPassword')}</Label>
            <Input
              id="setup-confirm-password"
              type="password"
              autoComplete="new-password"
              required
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          </div>

          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? t('auth:bootstrapping') : t('auth:bootstrapSubmit')}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
