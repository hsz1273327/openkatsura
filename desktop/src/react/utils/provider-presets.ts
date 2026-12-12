export interface ProviderPreset {
  value: string;
  label: string;
  labelZh?: string;
  url: string;
  api: string;
  local?: boolean;
  custom?: boolean;
  pluginId?: string;
  providerClass?: string;
}

/**
 * Core universal cloud API baselines built into OpenKatsura.
 * Specific third-party vendors (e.g. DeepSeek, Qwen Token Plan CN) and local
 * runtimes (e.g. llama.cpp, Ollama) are provided via Plugin Protocol 1.1
 * (`app/provider.provide`) plugins and merged dynamically at runtime.
 */
export const API_PROVIDER_PRESETS: ProviderPreset[] = [
  { value: 'openai',    label: 'OpenAI',        url: 'https://api.openai.com/v1', api: 'openai-completions', providerClass: 'cloud-api' },
  { value: 'anthropic', label: 'Anthropic',     url: 'https://api.anthropic.com', api: 'anthropic-messages', providerClass: 'cloud-api' },
  { value: 'gemini',    label: 'Google Gemini', url: 'https://generativelanguage.googleapis.com/v1beta', api: 'google-generative-ai', providerClass: 'cloud-api' },
];

export interface CuratedProviderPluginInfo {
  id: string;
  name: string;
  nameZh: string;
  providerClass: 'cloud-api' | 'local-runtime';
  examplePath: string;
}

export const CURATED_PROVIDER_PLUGINS: CuratedProviderPluginInfo[] = [
  {
    id: 'provider-llama-cpp',
    name: 'llama.cpp (Local GGUF Runtime)',
    nameZh: 'llama.cpp（本地 GGUF 运行时）',
    providerClass: 'local-runtime',
    examplePath: 'examples/plugins/provider-llama-cpp',
  },
  {
    id: 'provider-deepseek',
    name: 'DeepSeek',
    nameZh: 'DeepSeek 官方插件',
    providerClass: 'cloud-api',
    examplePath: 'examples/plugins/provider-deepseek',
  },
  {
    id: 'provider-deepseek-responses',
    name: 'DeepSeek (Responses)',
    nameZh: 'DeepSeek（Responses 接口）',
    providerClass: 'cloud-api',
    examplePath: 'examples/plugins/provider-deepseek-responses',
  },
  {
    id: 'provider-qwen-token-plan-cn',
    name: 'Qwen Token Plan CN',
    nameZh: '通义千问 Token Plan CN',
    providerClass: 'cloud-api',
    examplePath: 'examples/plugins/provider-qwen-token-plan-cn',
  },
  {
    id: 'provider-opencode-go',
    name: 'OpenCode Go',
    nameZh: 'OpenCode Go 官方插件',
    providerClass: 'cloud-api',
    examplePath: 'examples/plugins/provider-opencode-go',
  },
];

function currentLocale(): string | undefined {
  return typeof window === 'undefined' ? undefined : window.i18n?.locale;
}

export function getProviderPresetLabel(preset: ProviderPreset, locale = currentLocale()): string {
  return locale?.startsWith('zh') && preset.labelZh ? preset.labelZh : preset.label;
}
