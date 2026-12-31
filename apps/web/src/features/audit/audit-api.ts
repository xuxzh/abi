import {
  AccessAuditListResponseSchema,
  AuditRetentionPurgeResponseSchema,
  OperationAuditListResponseSchema,
  type AccessAuditListResponse,
  type AccessAuditOutcome,
  type AuditRetentionPurgeResponse,
  type OperationAuditListResponse,
  type OperationAuditOutcome,
} from '@abi/shared';
import { fetchApiData } from '@/lib/http';

export interface OperationAuditFilterParams {
  from?: string;
  to?: string;
  actor?: string;
  action?: string;
  outcome?: OperationAuditOutcome | '';
  traceId?: string;
  page: number;
  pageSize: number;
}

export interface AccessAuditFilterParams {
  from?: string;
  to?: string;
  username?: string;
  eventType?: string;
  outcome?: AccessAuditOutcome | '';
  traceId?: string;
  page: number;
  pageSize: number;
}

function toIsoParam(value?: string): string | undefined {
  if (!value || !value.trim()) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

function buildSearchParams(entries: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    const text = String(value).trim();
    if (text.length > 0) {
      params.set(key, text);
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export async function fetchOperationAuditLogs(
  filter: OperationAuditFilterParams,
  signal?: AbortSignal,
): Promise<OperationAuditListResponse> {
  const qs = buildSearchParams({
    from: toIsoParam(filter.from),
    to: toIsoParam(filter.to),
    actor: filter.actor,
    action: filter.action,
    outcome: filter.outcome || undefined,
    traceId: filter.traceId,
    page: filter.page,
    pageSize: filter.pageSize,
  });

  return fetchApiData(`/api/v1/audit/operations${qs}`, OperationAuditListResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function fetchAccessAuditLogs(
  filter: AccessAuditFilterParams,
  signal?: AbortSignal,
): Promise<AccessAuditListResponse> {
  const qs = buildSearchParams({
    from: toIsoParam(filter.from),
    to: toIsoParam(filter.to),
    username: filter.username,
    eventType: filter.eventType,
    outcome: filter.outcome || undefined,
    traceId: filter.traceId,
    page: filter.page,
    pageSize: filter.pageSize,
  });

  return fetchApiData(`/api/v1/audit/access${qs}`, AccessAuditListResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function purgeExpiredAuditLogs(): Promise<AuditRetentionPurgeResponse> {
  return fetchApiData('/api/v1/audit/retention/purge', AuditRetentionPurgeResponseSchema, {
    method: 'POST',
  });
}
