import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { useMemo } from 'react';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '@/i18n';
import { createAppQueryClient } from './query-client';
import { createAppRouter } from './router';

export interface AppProps {
  readonly initialPath?: string;
}

export function App({ initialPath }: AppProps) {
  const queryClient = useMemo(() => createAppQueryClient(), []);
  const router = useMemo(() => createAppRouter(initialPath), [initialPath]);

  return (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nextProvider>
  );
}
