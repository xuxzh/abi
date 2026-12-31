import { describe, expect, it } from 'vitest';
import {
  PLAIN_CHAT_SYSTEM_PROMPT,
  checkPlainChatContextWindow,
  estimateTextTokens,
  extractSafeAssistantText,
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
});
