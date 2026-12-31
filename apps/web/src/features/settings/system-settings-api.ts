import {
  DEFAULT_SYSTEM_SETTINGS,
  PublicSystemInfoSchema,
  SystemSettingsResponseSchema,
  type Locale,
  type PasswordPolicy,
  type PublicSystemInfo,
  type SystemSettingsResponse,
  type UpdateSystemSettingItem,
} from '@abi/shared';
import { useQuery } from '@tanstack/react-query';
import { fetchApiData } from '@/lib/http';

export const SYSTEM_SETTINGS_QUERY_KEY = ['system', 'settings'] as const;
export const PUBLIC_SYSTEM_INFO_QUERY_KEY = ['system', 'public'] as const;

export function applyInstanceTitle(instanceName: string): void {
  if (typeof document !== 'undefined' && instanceName.trim().length > 0) {
    document.title = instanceName.trim();
  }
}

export async function fetchPublicSystemInfo(signal?: AbortSignal): Promise<PublicSystemInfo> {
  return fetchApiData(
    '/api/v1/system/public',
    PublicSystemInfoSchema,
    { method: 'GET', signal },
    { skipAuth: true, skipAuthRefresh: true, skipForbiddenHandler: true },
  );
}

export function usePasswordPolicy(): PasswordPolicy {
  const { data } = useQuery({
    queryKey: PUBLIC_SYSTEM_INFO_QUERY_KEY,
    queryFn: ({ signal }) => fetchPublicSystemInfo(signal),
    retry: false,
    staleTime: 60_000,
  });
  return data?.passwordPolicy ?? DEFAULT_SYSTEM_SETTINGS['security.passwordPolicy'];
}

export async function fetchSystemSettings(
  signal?: AbortSignal,
): Promise<SystemSettingsResponse> {
  return fetchApiData('/api/v1/system/settings', SystemSettingsResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function updateSystemSettings(
  items: UpdateSystemSettingItem[],
): Promise<SystemSettingsResponse> {
  return fetchApiData('/api/v1/system/settings', SystemSettingsResponseSchema, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
}

export function extractInstanceBranding(response: SystemSettingsResponse): {
  instanceName: string;
  defaultLocale: Locale;
} | null {
  const nameItem = response.items.find((i) => i.key === 'instance.name');
  const localeItem = response.items.find((i) => i.key === 'instance.defaultLocale');
  if (!nameItem || nameItem.key !== 'instance.name') return null;
  if (!localeItem || localeItem.key !== 'instance.defaultLocale') return null;
  return {
    instanceName: nameItem.value,
    defaultLocale: localeItem.value,
  };
}
