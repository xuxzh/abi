import { describe, expect, it } from 'vitest';
import {
  computeLegacyV1TaskRequestFingerprint,
  computeTaskRequestFingerprint,
  doesTaskRequestMatchStoredFingerprint,
} from './task-fingerprint.js';

const REQ_1 = '11111111-1111-4111-8111-111111111111';
const REQ_2 = '22222222-2222-4222-8222-222222222222';
const MODEL_1 = '33333333-3333-4333-8333-333333333333';
const MODEL_2 = '44444444-4444-4444-8444-444444444444';
const TASK_1 = '55555555-5555-4555-8555-555555555555';
const DS_1 = '66666666-6666-4666-8666-666666666666';
const DS_2 = '77777777-7777-4777-8777-777777777777';
const CLAR_1 = '88888888-8888-4888-8888-888888888888';

describe('computeTaskRequestFingerprint', () => {
  it('produces identical versioned SHA-256 hash regardless of clientRequestId or key order', () => {
    const a = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      action: 'send',
      content: 'hello world',
      modelId: MODEL_1,
      historyMode: 'include_history',
    });
    const b = computeTaskRequestFingerprint({
      historyMode: 'include_history',
      modelId: MODEL_1,
      content: 'hello world',
      action: 'send',
      clientRequestId: REQ_2,
    });
    expect(a.version).toBe(2);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toEqual(b);
  });

  it('preserves meaningful whitespace in raw content', () => {
    const a = computeTaskRequestFingerprint({ clientRequestId: REQ_1, content: 'hello' });
    const b = computeTaskRequestFingerprint({ clientRequestId: REQ_1, content: ' hello ' });
    const c = computeTaskRequestFingerprint({ clientRequestId: REQ_1, content: 'hello\n' });
    expect(a.hash).not.toBe(b.hash);
    expect(a.hash).not.toBe(c.hash);
  });

  it('distinguishes omission from explicit default or explicit null clear', () => {
    const omittedAction = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'hi',
    });
    const explicitSend = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      action: 'send',
      content: 'hi',
    });
    expect(omittedAction.hash).not.toBe(explicitSend.hash);

    const omittedModel = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'hi',
    });
    const clearedModel = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'hi',
      modelId: null,
    });
    expect(omittedModel.hash).not.toBe(clearedModel.hash);

    const omittedSkill = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'hi',
    });
    const clearedSkill = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'hi',
      skillId: null,
    });
    const explicitSkill = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'hi',
      skillId: 'structured-answer',
    });
    expect(omittedSkill.hash).not.toBe(clearedSkill.hash);
    expect(clearedSkill.hash).not.toBe(explicitSkill.hash);
  });

  it('distinguishes modelId, historyMode, and relatedTaskId changes', () => {
    const base = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'hi',
      modelId: MODEL_1,
    });
    expect(
      computeTaskRequestFingerprint({
        clientRequestId: REQ_1,
        content: 'hi',
        modelId: MODEL_2,
      }).hash,
    ).not.toBe(base.hash);

    expect(
      computeTaskRequestFingerprint({
        clientRequestId: REQ_1,
        content: 'hi',
        modelId: MODEL_1,
        historyMode: 'current_turn_only',
      }).hash,
    ).not.toBe(base.hash);

    expect(
      computeTaskRequestFingerprint({
        clientRequestId: REQ_1,
        content: 'hi',
        modelId: MODEL_1,
        relatedTaskId: TASK_1,
      }).hash,
    ).not.toBe(base.hash);

    expect(
      computeTaskRequestFingerprint({
        clientRequestId: REQ_1,
        content: 'hi',
        modelId: MODEL_1,
        confirmedRecipient: {
          providerId: MODEL_2,
          protocol: 'anthropic_messages',
          providerConfigVersion: 1,
        },
      }).hash,
    ).not.toBe(base.hash);
  });

  it('distinguishes recipient protocol and configVersion changes in confirmedRecipient', () => {
    const v1 = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'hi',
      modelId: MODEL_1,
      historyMode: 'include_history',
      confirmedRecipient: {
        providerId: MODEL_2,
        protocol: 'openai_chat_completions',
        providerConfigVersion: 1,
      },
    });
    const v2 = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'hi',
      modelId: MODEL_1,
      historyMode: 'include_history',
      confirmedRecipient: {
        providerId: MODEL_2,
        protocol: 'openai_chat_completions',
        providerConfigVersion: 2,
      },
    });
    expect(v1.hash).not.toBe(v2.hash);
  });

  it('distinguishes dataSourceScope and clarificationResponse in v2 fingerprints', () => {
    const omitted = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'sales',
    });
    const noneScope = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'sales',
      dataSourceScope: { mode: 'none' },
    });
    const single1 = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'sales',
      dataSourceScope: { mode: 'single', dataSourceId: DS_1 },
    });
    const single2 = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'sales',
      dataSourceScope: { mode: 'single', dataSourceId: DS_2 },
    });
    const authAll = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'sales',
      dataSourceScope: { mode: 'authorized_all' },
    });
    expect(new Set([omitted.hash, noneScope.hash, single1.hash, single2.hash, authAll.hash]).size).toBe(5);

    const clarA = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'reply',
      clarificationResponse: {
        clarificationId: CLAR_1,
        selectedOptionIds: ['opt_a'],
      },
    });
    const clarB = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'reply',
      clarificationResponse: {
        clarificationId: CLAR_1,
        selectedOptionIds: ['opt_b'],
      },
    });
    const clarFree = computeTaskRequestFingerprint({
      clientRequestId: REQ_1,
      content: 'reply',
      clarificationResponse: {
        clarificationId: CLAR_1,
        freeText: 'completed orders',
      },
    });
    expect(new Set([clarA.hash, clarB.hash, clarFree.hash]).size).toBe(3);
  });

  it('maintains backward read compatibility with stored v1 fingerprints when v2 fields are omitted', () => {
    const plainReq = {
      clientRequestId: REQ_1,
      content: 'hello world',
      modelId: MODEL_1,
    };
    const v1 = computeLegacyV1TaskRequestFingerprint(plainReq);
    const v2 = computeTaskRequestFingerprint(plainReq);
    expect(v1.version).toBe(1);
    expect(v2.version).toBe(2);
    expect(v1.hash).not.toBe(v2.hash);

    expect(doesTaskRequestMatchStoredFingerprint(plainReq, 1, v1.hash)).toBe(true);
    expect(doesTaskRequestMatchStoredFingerprint(plainReq, 2, v2.hash)).toBe(true);
    expect(
      doesTaskRequestMatchStoredFingerprint(
        { ...plainReq, dataSourceScope: { mode: 'none' } },
        1,
        v1.hash,
      ),
    ).toBe(false);
    expect(
      doesTaskRequestMatchStoredFingerprint(
        {
          ...plainReq,
          clarificationResponse: { clarificationId: CLAR_1, freeText: 'ok' },
        },
        1,
        v1.hash,
      ),
    ).toBe(false);
  });
});
