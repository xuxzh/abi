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
import { ApiClientError } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { broadcastAuthIdentityChanged } from '@/stores/auth-sync';
import { submitLogin } from './auth-api';

export function LoginPage() {
  const { t } = useTranslation(['auth', 'common']);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const sessionExpiredNotice = useAuthStore((state) => state.sessionExpiredNotice);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrorMessage(null);
    setSubmitting(true);

    try {
      const result = await submitLogin({
        username: username.trim(),
        password,
      });
      useAuthStore.getState().applyAuthSession(result, queryClient);
      broadcastAuthIdentityChanged('login', result.user.id, result.sessionId);
      setPassword('');
      await navigate({ to: '/', replace: true });
    } catch (error) {
      if (error instanceof ApiClientError) {
        setErrorMessage(error.message);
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
        <CardTitle>{t('auth:loginTitle')}</CardTitle>
        <CardDescription>{t('auth:loginDescription')}</CardDescription>
      </CardHeader>

      <CardContent>
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          {sessionExpiredNotice && !errorMessage && (
            <Alert>{t('auth:sessionExpired')}</Alert>
          )}

          {errorMessage && <Alert variant="destructive">{errorMessage}</Alert>}

          <div className="space-y-1.5">
            <Label htmlFor="login-username">{t('auth:username')}</Label>
            <Input
              id="login-username"
              type="text"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="login-password">{t('auth:password')}</Label>
            <Input
              id="login-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? t('auth:loggingIn') : t('auth:loginSubmit')}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
