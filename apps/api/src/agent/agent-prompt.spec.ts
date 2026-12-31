import { describe, expect, it } from 'vitest';
import {
  MAX_CONTEXT_QA_PAIRS,
  PLAIN_CHAT_SYSTEM_PROMPT,
  buildHistoryPolicyPlaceholder,
  buildModelContextMessages,
  checkPlainChatContextWindow,
  estimateTextTokens,
  extractSafeAssistantText,
  formatConfirmedContextPrompt,
} from './agent-prompt.js';

describe('agent-prompt', () => {
  it('system prompt explicitly states plain chat boundary and forbids claiming DB queries', () => {
    expect(PLAIN_CHAT_SYSTEM_PROMPT).toMatch(/no data source|no business data|no SQL/i);
    expect(PLAIN_CHAT_SYSTEM_PROMPT).toMatch(/never claim/i);
    expect(PLAIN_CHAT_SYSTEM_PROMPT).toMatch(/internal reasoning|secrets/i);
  });

  it('estimates tokens conservatively for ASCII and CJK text', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('hello world')).toBeGreaterThan(0);
    expect(estimateTextTokens('中文测试查询销售额')).toBeGreaterThan(estimateTextTokens('abcd'));
  });

  it('accepts inputs within context window and rejects inputs exceeding window after reserving output', () => {
    const ok = checkPlainChatContextWindow({
      systemPrompt: PLAIN_CHAT_SYSTEM_PROMPT,
      userContent: 'What is a pivot table?',
      contextWindowTokens: 4096,
      maxOutputTokens: 1024,
    });
    expect(ok.fits).toBe(true);

    const tooLarge = checkPlainChatContextWindow({
      systemPrompt: PLAIN_CHAT_SYSTEM_PROMPT,
      userContent: 'x'.repeat(20_000),
      contextWindowTokens: 4096,
      maxOutputTokens: 1024,
    });
    expect(tooLarge.fits).toBe(false);
    expect(tooLarge.reasonCode).toBe('CONTEXT_WINDOW_EXCEEDED');
  });

  it('extracts only text content blocks and strips thinking/reasoning blocks', () => {
    const text = extractSafeAssistantText([
      { type: 'thinking', thinking: 'secret chain of thought' },
      { type: 'text', text: 'Final ' },
      { type: 'text', text: 'answer.' },
    ]);
    expect(text).toBe('Final answer.');
    expect(text).not.toContain('secret chain of thought');
  });

  it('caps history to at most 20 most recent complete Q&A pairs and keeps chronological order', () => {
    const historyPairs = Array.from({ length: 25 }, (_, i) => ({
      taskId: `t-${i + 1}`,
      userContent: `Q${i + 1}`,
      assistantContent: `A${i + 1}`,
    }));

    const result = buildModelContextMessages({
      systemPrompt: PLAIN_CHAT_SYSTEM_PROMPT,
      historyPairs,
      currentUserContent: 'Q26',
      contextWindowTokens: 32_768,
      maxOutputTokens: 1024,
    });

    expect(result.fits).toBe(true);
    expect(result.reasonCode).toBeNull();
    expect(MAX_CONTEXT_QA_PAIRS).toBe(20);
    expect(result.includedPairCount).toBe(20);
    expect(result.trimmedPairCount).toBe(5);
    const contents = result.messages.map((m) => m.content);
    expect(contents).not.toContain('Q1');
    expect(contents).not.toContain('A5');
    expect(contents).toContain('Q6');
    expect(contents).toContain('A25');
    expect(result.messages[0]).toEqual({ role: 'system', content: PLAIN_CHAT_SYSTEM_PROMPT });
    expect(result.messages.at(-1)).toEqual({ role: 'user', content: 'Q26' });
  });

  it('trims oldest whole Q&A pairs when exceeding window without truncating system prompt, skill, or current input', () => {
    const chunk = 'word '.repeat(60); // ~100 tokens
    const historyPairs = [
      { taskId: 't-1', userContent: `OLD_Q1 ${chunk}`, assistantContent: `OLD_A1 ${chunk}` },
      { taskId: 't-2', userContent: `MID_Q2 ${chunk}`, assistantContent: `MID_A2 ${chunk}` },
      { taskId: 't-3', userContent: `NEW_Q3 short`, assistantContent: `NEW_A3 short` },
    ];

    // Reserve output (256) + safety margin (256) = 512.
    // Give enough room for system + skill + NEW_Q3/NEW_A3 + currentUser, not OLD_Q1 or MID_Q2.
    const skillText = 'SKILL: Answer in structured bullet points.';
    const result = buildModelContextMessages({
      systemPrompt: PLAIN_CHAT_SYSTEM_PROMPT,
      skillContent: skillText,
      historyPairs,
      currentUserContent: 'CURRENT_QUESTION',
      contextWindowTokens: 820,
      maxOutputTokens: 256,
    });

    expect(result.fits).toBe(true);
    expect(result.includedPairCount).toBeLessThan(3);
    expect(result.trimmedPairCount).toBeGreaterThan(0);
    expect(result.messages[0]).toEqual({ role: 'system', content: PLAIN_CHAT_SYSTEM_PROMPT });
    expect(result.messages[1]).toEqual({ role: 'system', content: skillText });
    expect(result.messages.at(-1)).toEqual({ role: 'user', content: 'CURRENT_QUESTION' });

    const serialized = JSON.stringify(result.messages);
    expect(serialized).not.toContain('OLD_Q1');
    expect(serialized).not.toContain('OLD_A1');
    // Whole-pair invariant: never include a user question without its matching assistant answer.
    const nonSystemBeforeCurrent = result.messages.filter((m) => m.role !== 'system').slice(0, -1);
    expect(nonSystemBeforeCurrent.length % 2).toBe(0);
  });

  it('rejects with CONTEXT_WINDOW_EXCEEDED when required system + skill + current input exceed window', () => {
    const result = buildModelContextMessages({
      systemPrompt: PLAIN_CHAT_SYSTEM_PROMPT,
      skillContent: 'SKILL: Be concise.',
      historyPairs: [{ taskId: 't-1', userContent: 'hi', assistantContent: 'hello' }],
      currentUserContent: 'x'.repeat(20_000),
      contextWindowTokens: 4096,
      maxOutputTokens: 1024,
    });

    expect(result.fits).toBe(false);
    expect(result.reasonCode).toBe('CONTEXT_WINDOW_EXCEEDED');
    expect(result.messages).toHaveLength(0);
  });

  it('formats confirmed exploration context only when non-empty and builds zero-value policy placeholders', () => {
    expect(formatConfirmedContextPrompt(null)).toBeNull();
    expect(formatConfirmedContextPrompt({})).toBeNull();
    const formatted = formatConfirmedContextPrompt({
      appliedMetricCodes: ['effective_sales'],
      preferredCurrency: 'CNY',
      confirmedClarifications: [
        {
          clarificationId: '11111111-1111-4111-8111-111111111111',
          summary: 'Status? -> Completed orders only',
          confirmedAt: '2026-12-31T12:00:00.000Z',
        },
      ],
    });
    expect(formatted).toContain('effective_sales');
    expect(formatted).toContain('CNY');
    expect(formatted).toContain('Completed orders only');

    expect(buildHistoryPolicyPlaceholder('permission_denied')).toMatch(/revoked or denied/i);
    expect(buildHistoryPolicyPlaceholder('data_source_inactive')).toMatch(/inactive/i);
    expect(buildHistoryPolicyPlaceholder('egress_tightened', 'metadata_only')).toContain(
      'metadata_only',
    );
  });
});
