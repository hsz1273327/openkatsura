# Official DeepSeek Provider Plugin

Registers DeepSeek (`https://api.deepseek.com`, OpenAI-compatible Chat Completions) as a typed `cloud-api` provider via Plugin Protocol 1.1 (`app/provider.provide`).

> Migration note: Registers under the canonical `deepseek` ID by default; when a legacy built-in `deepseek` entry is still present in the host runtime, it safely falls back to `deepseek-cloud` (or a custom `providerId` configured in plugin settings) without colliding.
