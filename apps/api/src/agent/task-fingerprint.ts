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

/**
 * Computes a versioned, deterministic SHA-256 fingerprint over the client's
 * meaningful submission fields.
 *
 * Explicitly includes: action, raw content (whitespace preserved), explicit
 * modelId/skillId/historyMode/relatedTaskId, and omission vs explicit null/default.
 * Explicitly excludes: clientRequestId, server time, resolved default model, pricing.
 */
export function computeTaskRequestFingerprint(input: SubmitTaskRequest): TaskRequestFingerprint {
  const canonical = {
    v: TASK_REQUEST_FINGERPRINT_VERSION,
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

  const hash = createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  return {
    version: TASK_REQUEST_FINGERPRINT_VERSION,
    hash,
  };
}
