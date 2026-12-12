import { describe, expect, it } from 'vitest';

import { API_PROVIDER_PRESETS, CURATED_PROVIDER_PLUGINS } from '../../utils/provider-presets';

describe('provider presets', () => {
  it('keeps only universal cloud API baselines in core presets', () => {
    const ids = API_PROVIDER_PRESETS.map((p) => p.value);
    expect(ids).toEqual(['openai', 'anthropic', 'gemini']);
  });

  it('excludes legacy third-party vendors and local runtimes from core presets', () => {
    const ids = new Set(API_PROVIDER_PRESETS.map((p) => p.value));
    for (const legacyId of ['ollama', 'xai', 'groq', 'mistral', 'minimax', 'siliconflow', 'mimo']) {
      expect(ids.has(legacyId)).toBe(false);
    }
  });

  it('lists curated official provider plugins for discovery', () => {
    expect(CURATED_PROVIDER_PLUGINS.map((p) => p.id)).toEqual([
      'provider-llama-cpp',
      'provider-deepseek',
      'provider-deepseek-responses',
      'provider-qwen-token-plan-cn',
      'provider-opencode-go',
    ]);
  });
});
