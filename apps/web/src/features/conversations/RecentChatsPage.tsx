import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { MessageSquarePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui';
import {
  DEFAULT_RECENT_CONVERSATIONS_QUERY,
  conversationsListQueryKey,
  fetchConversations,
} from './conversations-api';

export function RecentChatsPage() {
  const { t } = useTranslation(['conversations', 'common']);

  const listQuery = useQuery({
    queryKey: conversationsListQueryKey(DEFAULT_RECENT_CONVERSATIONS_QUERY),
    queryFn: ({ signal }) => fetchConversations(DEFAULT_RECENT_CONVERSATIONS_QUERY, signal),
    retry: false,
  });

  return (
    <div className="mx-auto w-full max-w-4xl">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-4">
          <div>
            <CardTitle>{t('conversations:recentChatsPageTitle')}</CardTitle>
            <CardDescription>{t('conversations:recentChatsPageDescription')}</CardDescription>
          </div>
          <Button asChild size="sm">
            <Link to="/workspace">
              <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
              {t('conversations:newChatButton')}
            </Link>
          </Button>
        </CardHeader>
        <CardContent className="space-y-2">
          {listQuery.isPending && (
            <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
          )}

          {listQuery.isError && (
            <Alert variant="destructive">
              {listQuery.error instanceof Error
                ? listQuery.error.message
                : String(listQuery.error)}
            </Alert>
          )}

          {listQuery.isSuccess && listQuery.data.items.length === 0 && (
            <p className="text-sm text-muted-foreground">{t('conversations:emptyList')}</p>
          )}

          {listQuery.data && listQuery.data.items.length > 0 && (
            <ul className="divide-y divide-split rounded-sm border border-border">
              {listQuery.data.items.map((item) => (
                <li key={item.id}>
                  <Link
                    to="/workspace/$conversationId"
                    params={{ conversationId: item.id }}
                    className="flex items-center justify-between px-4 py-3 text-sm transition-colors hover:bg-accent/60"
                  >
                    <span className="truncate font-medium">
                      {item.title || t('conversations:untitledConversation')}
                    </span>
                    <span className="ml-4 shrink-0 text-xs text-muted-foreground">
                      {new Date(item.lastActivityAt).toLocaleString()}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
