import {
  PendingSubmissionRecordSchema,
  type PendingSubmissionRecord,
} from '@abi/shared';

export const PENDING_SUBMISSION_STORAGE_KEY = 'abi.pending_submission';

function getSessionStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) {
      return null;
    }
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function readPendingSubmission(
  expectedUserId: string | null,
): PendingSubmissionRecord | null {
  const storage = getSessionStorage();
  if (!storage) {
    return null;
  }

  if (!expectedUserId) {
    clearPendingSubmission();
    return null;
  }

  let raw: string | null;
  try {
    raw = storage.getItem(PENDING_SUBMISSION_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) {
    return null;
  }

  try {
    const parsedJson = JSON.parse(raw) as unknown;
    const validated = PendingSubmissionRecordSchema.safeParse(parsedJson);
    if (!validated.success || validated.data.userId !== expectedUserId) {
      clearPendingSubmission();
      return null;
    }
    return validated.data;
  } catch {
    clearPendingSubmission();
    return null;
  }
}

export function writePendingSubmission(record: PendingSubmissionRecord): void {
  const validated = PendingSubmissionRecordSchema.parse(record);
  const storage = getSessionStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(PENDING_SUBMISSION_STORAGE_KEY, JSON.stringify(validated));
  } catch {
    // Ignore storage quota/access errors when sessionStorage is blocked.
  }
}

export function clearPendingSubmission(): void {
  const storage = getSessionStorage();
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(PENDING_SUBMISSION_STORAGE_KEY);
  } catch {
    // Ignore storage access errors when sessionStorage is blocked.
  }
}
