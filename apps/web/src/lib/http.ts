import {
  ApiErrorEnvelopeSchema,
  HealthResponseSchema,
  apiSuccessEnvelopeSchema,
  type HealthResponse,
} from '@abi/shared';
import type { z } from 'zod';

export class ApiClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode?: string,
    readonly traceId?: string,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new ApiClientError(`Invalid JSON response (status ${response.status})`, response.status);
  }
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const response = await fetch('/health', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  const body = await readJsonBody(response);
  const parsed = HealthResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiClientError('Invalid health response payload', response.status);
  }
  return parsed.data;
}

export async function fetchApiData<T extends z.ZodTypeAny>(
  path: string,
  dataSchema: T,
  init?: RequestInit,
): Promise<z.infer<T>> {
  const response = await fetch(path, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const body = await readJsonBody(response);
  if (!response.ok) {
    const err = ApiErrorEnvelopeSchema.safeParse(body);
    if (err.success) {
      throw new ApiClientError(err.data.message, response.status, err.data.errorCode, err.data.traceId);
    }
    throw new ApiClientError(`Request failed with status ${response.status}`, response.status);
  }
  const envelope = apiSuccessEnvelopeSchema(dataSchema).safeParse(body);
  if (!envelope.success) {
    throw new ApiClientError('Invalid API response envelope', response.status);
  }
  return (envelope.data as { data: z.infer<T> }).data;
}
