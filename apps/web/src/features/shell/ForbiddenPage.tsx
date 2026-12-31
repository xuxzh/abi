import { Link } from '@tanstack/react-router';
import { ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui';
import { useAuthStore } from '@/stores/auth-store';

export function ForbiddenPage() {
  const { t } = useTranslation(['shell']);
  const defaultRoute = useAuthStore((state) => state.capabilities?.defaultRoute ?? '/');

  return (
    <div className="mx-auto flex w-full max-w-lg items-center justify-center py-12">
      <Card className="w-full">
        <CardHeader>
          <div className="flex items-center gap-2 text-destructive">
            <ShieldAlert className="h-5 w-5" aria-hidden="true" />
            <CardTitle>{t('shell:forbiddenTitle')}</CardTitle>
          </div>
          <CardDescription>{t('shell:forbiddenDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild variant="secondary" size="sm">
            <Link to={defaultRoute}>{t('shell:goDefaultHome')}</Link>
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
