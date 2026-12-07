# Typed Provider Runtime & Provider Plugin Guide / 类型化供应商运行时与 Provider 插件开发指南

> **Protocol**: Plugin Protocol 1.1 (`app/provider.provide`)  
> **Provider Classes**: `cloud-api` | `local-runtime`

---

## 1. Architecture & Core vs. Plugin Boundaries / 架构与核心/插件边界

OpenKatsura models all AI providers under **two first-class runtime classes** (`core/provider-types.ts`):

| Provider Class | Description / 说明 | Typical Examples / 典型示例 | Concurrency Model / 并发策略 |
| --- | --- | --- | --- |
| `cloud-api` | Stateless HTTP/SSE API endpoints with API key or OAuth credentials. / 无状态云端 HTTP/SSE 接口（API Key 或 OAuth）。 | OpenAI, Anthropic, Gemini API, DeepSeek, Qwen Token Plan CN | Standard upstream rate-limit / retry |
| `local-runtime` | Local inference servers sharing GPU/VRAM/RAM on the host or LAN. / 共享本机或局域网 GPU/VRAM 资源的本地推理运行时。 | `llama.cpp` (`llama-server`), `whisper.cpp`, Kokoro-FastAPI, Ollama (3rd-party plugin) | Queued via `LocalRuntimeScheduler` hardware anchor |

### Core vs. Plugin Boundary / 核心与插件边界
- **Core (`core/`)** ships only **universal protocol baselines**:
  - Chat / Responses (`openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`)
  - Audio STT (`openai-audio-transcriptions` — `/v1/audio/transcriptions`)
  - Audio TTS (`openai-audio-speech` — `/v1/audio/speech`)
  - Judge / Classifier discovery & execution (`core/judge-client.ts`)
  - Thin `MediaAdapterRegistry` skeletons for `imageGeneration` and `videoGeneration` (serious image/video pipelines belong in workflow plugins such as ComfyUI).
- **Plugins (`examples/plugins/provider-*` or third-party plugins)** own vendor-specific catalogs, regional plans, local runtime probes, and custom media adapters via Plugin Protocol 1.1 (`app/provider.provide`).
- **No Web-Bridge Scraping**: Stateful cookie/session web-bridge providers are intentionally excluded from core and official plugins for account-safety and ToS compliance. User-initiated browser co-pilot workflows are tracked separately under the Chrome Extension roadmap (Milestone #8).

---

## 2. Official Curated Provider Plugins / 官方维护的 Provider 插件

OpenKatsura maintains three official reference provider plugins under `examples/plugins/`:

| Plugin Directory | Provider Class | Capabilities | Notes / 说明 |
| --- | --- | --- | --- |
| [`examples/plugins/provider-deepseek`](../examples/plugins/provider-deepseek) | `cloud-api` | `app/provider.provide` | DeepSeek official OpenAI-compatible API (`deepseek-chat`, `deepseek-reasoner`). Registers canonical ID `deepseek` (falls back to `deepseek-cloud` if a legacy built-in entry exists). |
| [`examples/plugins/provider-qwen-token-plan-cn`](../examples/plugins/provider-qwen-token-plan-cn) | `cloud-api` | `app/provider.provide` | Alibaba Cloud DashScope Qwen Token Plan CN (`qwen-token-plan-cn`, `isCodingPlan: true`). |
| [`examples/plugins/provider-llama-cpp`](../examples/plugins/provider-llama-cpp) | `local-runtime` | `app/provider.provide`, `app/network.fetch` | Local `llama-server` (`127.0.0.1:8080`) with live `/health`, `/props`, and `/slots` probing and `maxConcurrentRequests` synchronization. |

### Enabling an Official Provider Plugin / 启用方式
1. Install or link the plugin folder into your OpenKatsura plugins directory (`~/.katsura/plugins/`).
2. Open **Settings → Plugins**, enable the plugin, and grant **`app/provider.provide`** (and **`app/network.fetch`** for `provider-llama-cpp` health/slot probing).
3. Granting `app/provider.provide` automatically reloads the plugin so the provider appears immediately in **Settings → Providers** (grouped under **Local Runtime**, **Coding Plan**, or **API**).

---

## 3. Authoring a Third-Party Provider Plugin / 编写第三方 Provider 插件

Third-party developers can add **Ollama**, **ComfyUI image/video workflows**, **vLLM**, **Fish Speech**, or custom internal gateways without modifying OpenKatsura core.

### 3.1 `manifest.json` (Plugin Protocol 1.1)

```json
{
  "manifestVersion": "1.1",
  "id": "provider-ollama",
  "name": "Ollama Local Runtime",
  "version": "1.0.0",
  "description": "Local-runtime provider plugin for Ollama.",
  "entry": "index.js",
  "execution": "in-process",
  "capabilities": [
    "app/provider.provide",
    "app/network.fetch"
  ],
  "network": {
    "allowedHosts": ["127.0.0.1"],
    "methods": ["GET", "POST"],
    "timeoutMs": 15000
  },
  "activation": {
    "mode": "on-startup"
  }
}
```

Validate your manifest before loading:
```bash
npm run validate:plugin-manifest -- ./path/to/manifest.json
```

### 3.2 Registering via EventBus (`provider:register`)

```js
export async function activate(ctx) {
  const res = await ctx.bus.request("provider:register", {
    provider: {
      id: "ollama-local",
      displayName: "Ollama (Local)",
      providerClass: "local-runtime",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      auth: { type: "none" },
      runtimePolicy: {
        maxConcurrentRequests: 1,
        allowBackgroundTasks: false,
        hardwareAnchor: "local-gpu-0",
      },
      models: [
        { id: "qwen3:8b", name: "Qwen3 8B", contextWindow: 32768 },
      ],
    },
  });

  if (!res?.ok) {
    ctx.log?.warn?.(`provider:register failed: ${res?.error}`);
  }
}

export async function deactivate(ctx) {
  await ctx.bus.request("provider:unregister", { providerId: "ollama-local" });
}
```

> **Lifecycle & Safety Guarantees**:
> - **Ownership isolation**: A plugin cannot overwrite or unregister a built-in provider or another plugin's provider.
> - **Atomic rollback**: If `ProviderRegistry.reload()` fails during registration, the previous contribution is automatically restored.
> - **Automatic cleanup**: When a plugin is disabled or unloaded, the host automatically removes all providers it registered on `plugin_unloaded`.

### 3.3 ComfyUI / Custom Image & Video Workflows
Core intentionally keeps `imageGeneration` and `videoGeneration` thin. To integrate ComfyUI or multi-node workflows:
1. Declare `capabilities.media.imageGeneration` or `capabilities.media.videoGeneration` with a custom `protocolId` (e.g., `"comfyui-workflow-image"`).
2. Register the matching adapter into `MediaAdapterRegistry` to submit workflow JSON graphs and poll ComfyUI `/history/{prompt_id}`.

---

## 4. `local-runtime` Concurrency Protection / 本地运行时并发保护

Local GPUs/VRAM cannot safely run concurrent LLM chat, Judge classification, Whisper STT, and TTS synthesis simultaneously without risking OOM or severe thrashing.

`LocalRuntimeScheduler` (`core/local-runtime-scheduler.ts`) protects all `local-runtime` workloads:
- **Shared Hardware Anchor**: Providers with the same `runtimePolicy.hardwareAnchor` (or same `host:port` when omitted) share one concurrency queue.
- **Cross-Modality Coordination**: Chat (`HanaEngine`), Judge (`JudgeClient`), STT (`SpeechRecognitionService`), and TTS (`SpeechGenerationService`) all schedule through the same anchor queue when targeting a `local-runtime` provider.
- **Foreground Priority**: Interactive foreground requests jump ahead of background tasks; background tasks can be disabled entirely with `allowBackgroundTasks: false`.
- **Dynamic Slot Sync**: `llama-server` probes (`GET /slots`) update the anchor's `maxConcurrentRequests` cap dynamically.

---

## 5. Audio (TTS / STT) & Judge Settings / 音频与判别模型配置

### 5.1 Speech Synthesis (TTS) & Speech Recognition (STT)
- **Universal Baseline**:
  - STT: `openai-audio-transcriptions` (`POST {baseUrl}/audio/transcriptions`)
  - TTS: `openai-audio-speech` (`POST {baseUrl}/audio/speech`) — automatically omits `Authorization` when `apiKey` is empty, working out of the box with local OpenAI-compatible TTS servers (Kokoro-FastAPI, Fish Speech, GGUF TTS gateways).
- **REST Endpoints**:
  - `GET /api/media/tts/providers` / `PUT /api/media/tts/config` (`settings.read` / `settings.write`)
  - `POST /api/media/tts/generate` (`chat` scope; enforces `config.enabled === true`)
  - `GET /api/media/generated/:filename` serves generated audio with full HTTP Range streaming and `audio/mpeg` (`.mp3`), `audio/wav` (`.wav`), `audio/ogg` (`.ogg`), `audio/flac` (`.flac`), and `audio/opus` (`.opus`) MIME types.
  - `GET /api/speech-recognition/providers` / `PUT /api/speech-recognition/config` for STT.
- **Settings UI**: Configure both STT and TTS providers, enable toggles, and default models in **Settings → Media**.

### 5.2 Judge / Classifier Models
- **Discovery Sources**: `JudgeClient` aggregates models from (1) plugin registration, (2) provider `capabilities.judge`, (3) user catalog `capabilities.judge`, and (4) Pi SDK native `classifier` models.
- **REST Endpoints**:
  - `GET /api/judge/models` — returns discovered judge models and persisted `defaultModel`.
  - `GET /api/judge/config` / `PUT /api/judge/config` — reads/saves the default judge model (`settings.read` / `settings.write`).
  - `POST /api/judge/classify` — runs structured classification (automatically uses the persisted `defaultModel` when `model` is omitted).
- **Settings UI**: View discovered judge models (with source badges & labels) and choose the default judge model in **Settings → Providers → Judge & Classifier Models**.
