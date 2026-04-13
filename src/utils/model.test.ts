import { describe, expect, test } from 'bun:test';
import {
  getReasoningEffortsForCodexModel,
  normalizeReasoningEffort,
  normalizeReasoningEffortForCodexModel,
} from './model.js';

describe('Codex reasoning efforts', () => {
  test('accepts minimal as a safe alias for none', () => {
    expect(normalizeReasoningEffort('minimal')).toBe('none');
  });

  test('omits none for gpt-5.3-codex-spark', () => {
    expect(getReasoningEffortsForCodexModel('openai-codex:gpt-5.3-codex-spark').map((effort) => effort.id))
      .toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  test('falls back when an effort is unsupported by the selected Codex model', () => {
    expect(normalizeReasoningEffortForCodexModel('none', 'openai-codex:gpt-5.3-codex-spark'))
      .toBe('medium');
  });
});
