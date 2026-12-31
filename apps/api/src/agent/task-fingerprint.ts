import { createHash } from 'node:crypto';
import { TASK_REQUEST_FINGERPRINT_VERSION, type SubmitTaskRequest } from '@abi/shared';

export interface TaskRequestFingerprint {
  readonly version: number;
  readonly hash: string;
}

type OptionalField<T> = { readonly present: false } | { readonly present: true; readonly value: T };

function encodeOptional<T>(hasOwn: boolean, value: T | undefined): OptionalField<T> {
  if (!hasOwn || value === undefined) {
    return { present: false };
  }
  return { present: true, value };
}

function buildV1Canonical(input: SubmitTaskRequest) {
  return {
    v: 1,
    action: encodeOptional(Object.prototype.hasOwnProperty.call(input, 'action'), input.action),
    content: input.content,
    modelId: encodeOptional(Object.prototype.hasOwnProperty.call(input, 'modelId'), input.modelId),
    skillId: encodeOptional(Object.prototype.hasOwnProperty.call(input, 'skillId'), input.skillId),
    historyMode: encodeOptional(
      Object.prototype.hasOwnProperty.call(input, 'historyMode'),
      input.historyMode,
    ),
    confirmedRecipient: encodeOptional(
      Object.prototype.hasOwnProperty.call(input, 'confirmedRecipient'),
      input.confirmedRecipient
        ? {
            providerId: input.confirmedRecipient.providerId,
            protocol: input.confirmedRecipient.protocol,
            providerConfigVersion: input.confirmedRecipient.providerConfigVersion,
          }
        : input.confirmedRecipient,
    ),
    relatedTaskId: encodeOptional(
      Object.prototype.hasOwnProperty.call(input, 'relatedTaskId'),
      input.relatedTaskId,
    ),
  };
}

function buildCanonicalDataSourceScope(scope: SubmitTaskRequest['dataSourceScope']) {
  if (!scope) return scope;
  if (scope.mode === 'single') {
    return { mode: 'single' as const, dataSourceId: scope.dataSourceId };
  }
  return { mode: scope.mode };
}

function buildCanonicalClarificationResponse(resp: SubmitTaskRequest['clarificationResponse']) {
  if (!resp) return resp;
  return {
    clarificationId: resp.clarificationId,
    selectedOptionIds: encodeOptional(
      Object.prototype.hasOwnProperty.call(resp, 'selectedOptionIds'),
      resp.selectedOptionIds,
    ),
    freeText: encodeOptional(
      Object.prototype.hasOwnProperty.call(resp, 'freeText'),
      resp.freeText,
    ),
  };
}

/**
 * Computes the legacy v1 SHA-256 fingerprint for backward-compatible idempotency
 * reads of pre-M4 persisted tasks (`request_fingerprint_version = 1`).
 */
export function computeLegacyV1TaskRequestFingerprint(
  input: SubmitTaskRequest,
): TaskRequestFingerprint {
  const hash = createHash('sha256')
    .update(JSON.stringify(buildV1Canonical(input)), 'utf8')
    .digest('hex');
  return {
    version: 1,
    hash,
  };
}

/**
 * Computes a versioned, deterministic SHA-256 fingerprint over the client's
 * meaningful submission fields.
 *
 * v2 explicitly includes: action, raw content (whitespace preserved), explicit
 * modelId/skillId/historyMode/confirmedRecipient/relatedTaskId, dataSourceScope,
 * clarificationResponse, and omission vs explicit null/default.
 * Explicitly excludes: clientRequestId, server time, resolved default model, pricing.
 */
export function computeTaskRequestFingerprint(input: SubmitTaskRequest): TaskRequestFingerprint {
  const canonical = {
    ...buildV1Canonical(input),
    v: TASK_REQUEST_FINGERPRINT_VERSION,
    dataSourceScope: encodeOptional(
      Object.prototype.hasOwnProperty.call(input, 'dataSourceScope'),
      buildCanonicalDataSourceScope(input.dataSourceScope),
    ),
    clarificationResponse: encodeOptional(
      Object.prototype.hasOwnProperty.call(input, 'clarificationResponse'),
      buildCanonicalClarificationResponse(input.clarificationResponse),
    ),
  };

  const hash = createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  return {
    version: TASK_REQUEST_FINGERPRINT_VERSION,
    hash,
  };
}

/**
 * Checks whether an incoming SubmitTaskRequest matches a persisted task's
 * stored fingerprint version and hash (supporting both v1 historical tasks and v2 tasks).
 */
export function doesTaskRequestMatchStoredFingerprint(
  input: SubmitTaskRequest,
  storedVersion: number,
  storedHash: string,
): boolean {
  const normalizedHash = storedHash.trim();
  if (storedVersion === TASK_REQUEST_FINGERPRINT_VERSION) {
    return computeTaskRequestFingerprint(input).hash === normalizedHash;
  }
  if (storedVersion === 1) {
    const hasV2Fields =
      input.dataSourceScope !== undefined || input.clarificationResponse !== undefined;
    if (hasV2Fields) {
      return false;
    }
    return computeLegacyV1TaskRequestFingerprint(input).hash === normalizedHash;
  }
  return false;
}
