/**
 * SpeechGenerationService — Thin TTS (`speechGeneration`) execution & plugin adapter registry.
 *
 * Mirrors SpeechRecognitionService:
 * - Resolves models from ProviderRegistry (`speech_generation` capability)
 * - Dispatches to built-in or plugin-registered adapters via MediaAdapterRegistry
 * - Integrates with LocalRuntimeScheduler when targeting `local-runtime` providers so
 *   concurrent local voice + LLM workloads share the same hardware concurrency anchor.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { MediaAdapterRegistry } from "./media-adapter-registry.ts";
import {
  resolveLocalRuntimeAnchorKey,
  type LocalRuntimeScheduler,
} from "./local-runtime-scheduler.ts";
import {
  AUDIO_FORMAT_MIME,
  builtinSpeechGenerationAdapters,
  normalizeAudioFormat,
  type SpeechGenerationAdapter,
} from "./speech-generation/adapters.ts";
import { createModuleLogger } from "../lib/debug-log.ts";

const CAPABILITY = "speech_generation";
const log = createModuleLogger("speech-generation");

export interface SpeechGenerationModelRef {
  provider: string;
  id: string;
}

export interface SpeechGenerationConfig {
  enabled: boolean;
  defaultModel?: SpeechGenerationModelRef;
  defaultVoice?: string;
  defaultFormat?: string;
}

export interface SpeechGenerationRequest {
  text: string;
  providerId?: string;
  provider?: string;
  modelId?: string;
  model?: string;
  voice?: string;
  format?: string;
  speed?: number;
  instructions?: string;
  signal?: AbortSignal;
}

export interface SpeechGenerationResult {
  ok: true;
  providerId: string;
  modelId: string;
  protocolId: string;
  voice?: string;
  format: string;
  mime: string;
  bytes: number;
  durationMs: number;
  filename?: string;
  url?: string;
  audioBase64?: string;
}

interface ProviderModelDescriptor {
  id: string;
  name?: string;
  displayName?: string;
  protocolId?: string;
  defaultVoice?: string;
  adapterAvailable?: boolean;
}

interface ProviderDescriptor {
  id?: string;
  providerId: string;
  displayName?: string;
  baseUrl?: string;
  providerClass?: string;
  runtimePolicy?: {
    maxConcurrentRequests?: number;
    allowBackgroundTasks?: boolean;
    hardwareAnchor?: string;
  };
  models?: ProviderModelDescriptor[];
}

interface ProviderRegistryLike {
  get?: (providerId: string) => ProviderDescriptor | null | undefined;
  getMediaProviders: (capability: string) => ProviderDescriptor[];
  getMediaProviderCredentialStatus?: (providerId: string, capability: string) => Record<string, unknown>;
  getCredentials: (providerId: string) => { apiKey?: string; baseUrl?: string } | null | undefined;
  resolveMediaModel: (input: {
    providerId: string;
    modelId: string;
    capability: string;
  }) => {
    providerId: string;
    provider: ProviderDescriptor;
    model: ProviderModelDescriptor;
    credentialLane?: { providerId?: string };
  };
}

interface PreferencesLike {
  getSpeechGenerationConfig?: () => SpeechGenerationConfig;
  setSpeechGenerationConfig?: (config: SpeechGenerationConfig) => SpeechGenerationConfig;
}

export interface SpeechGenerationServiceOptions {
  providerRegistry: ProviderRegistryLike;
  preferences: PreferencesLike;
  generatedDir?: string | null;
  localRuntimeScheduler?: LocalRuntimeScheduler | null;
  fetch?: typeof globalThis.fetch;
  logger?: { warn?: (msg: string) => void };
  adapters?: SpeechGenerationAdapter[];
}

export class SpeechGenerationService {
  private readonly _providers: ProviderRegistryLike;
  private readonly _prefs: PreferencesLike;
  private readonly _generatedDir: string | null;
  private readonly _localRuntimeScheduler: LocalRuntimeScheduler | null;
  private readonly _fetch: typeof globalThis.fetch | undefined;
  private readonly _logger: { warn?: (msg: string) => void };
  private readonly _registry: MediaAdapterRegistry;

  constructor({
    providerRegistry,
    preferences,
    generatedDir = null,
    localRuntimeScheduler = null,
    fetch,
    logger = log,
    adapters = builtinSpeechGenerationAdapters,
  }: SpeechGenerationServiceOptions) {
    if (!providerRegistry) throw new Error("SpeechGenerationService requires providerRegistry");
    if (!preferences) throw new Error("SpeechGenerationService requires preferences");
    this._providers = providerRegistry;
    this._prefs = preferences;
    this._generatedDir = generatedDir ? path.resolve(generatedDir) : null;
    this._localRuntimeScheduler = localRuntimeScheduler || null;
    this._fetch = fetch;
    this._logger = logger;
    this._registry = new MediaAdapterRegistry();
    for (const adapter of adapters || []) {
      this.registerAdapter(adapter);
    }
  }

  registerAdapter(adapter: SpeechGenerationAdapter): void {
    this._registry.register(adapter);
  }

  unregisterAdapter(adapterId: string): void {
    this._registry.unregister(adapterId);
  }

  hasAdapterForModel(providerId: string, model: ProviderModelDescriptor | null | undefined): boolean {
    if (!model?.protocolId) return false;
    return Boolean(this._registry.getProtocol(model.protocolId) || this._registry.get(providerId));
  }

  listProviders(): {
    providers: Record<string, Record<string, unknown>>;
    config: SpeechGenerationConfig;
  } {
    const next: Record<string, Record<string, unknown>> = {};
    for (const provider of this._providers.getMediaProviders(CAPABILITY) || []) {
      const providerId = provider.providerId;
      const models = (provider.models || [])
        .map((model) => ({
          ...model,
          adapterAvailable: this.hasAdapterForModel(providerId, model),
        }))
        .filter((model) => model.adapterAvailable);
      if (!models.length) continue;
      const credentialStatus = this._providers.getMediaProviderCredentialStatus?.(providerId, CAPABILITY) || {};
      next[providerId] = {
        ...provider,
        ...credentialStatus,
        models,
        availableModels: models.map((model) => ({
          id: model.id,
          name: model.displayName || model.name || model.id,
        })),
      };
    }
    return {
      providers: next,
      config: this.getConfig(),
    };
  }

  getConfig(): SpeechGenerationConfig {
    return this._prefs.getSpeechGenerationConfig?.() || { enabled: false };
  }

  setConfig(patch: Record<string, unknown>): SpeechGenerationConfig {
    const next = normalizeSpeechGenerationConfigPatch(patch, this.getConfig());
    if (next.defaultModel) {
      const listed = this.listProviders().providers;
      const provider = listed[next.defaultModel.provider] as { models?: ProviderModelDescriptor[] } | undefined;
      if (!provider?.models?.some((model) => model.id === next.defaultModel?.id)) {
        throw new Error("speech generation default model is unavailable");
      }
    }
    return this._prefs.setSpeechGenerationConfig?.(next) || next;
  }

  async generateSpeech(payload: SpeechGenerationRequest): Promise<SpeechGenerationResult> {
    const startedAt = Date.now();
    const text = typeof payload?.text === "string" ? payload.text.trim() : "";
    if (!text) {
      throw new Error("text is required for speech generation");
    }

    const config = this.getConfig();
    if (!config.enabled) {
      throw new Error("speech generation is disabled");
    }
    const targetProvider = String(payload.providerId || payload.provider || config.defaultModel?.provider || "").trim();
    const targetModel = String(payload.modelId || payload.model || config.defaultModel?.id || "").trim();
    if (!targetProvider || !targetModel) {
      throw new Error("speech generation model is not configured");
    }

    const target = this._providers.resolveMediaModel({
      providerId: targetProvider,
      modelId: targetModel,
      capability: CAPABILITY,
    });
    const protocolId = target.model.protocolId || "";
    const adapter = (
      (protocolId ? this._registry.getProtocol(protocolId) : null)
      || this._registry.get(target.providerId)
    ) as SpeechGenerationAdapter | null;

    if (!adapter?.synthesize) {
      throw new Error(`No speech generation adapter registered for protocol "${protocolId}"`);
    }

    const credentialProviderId = target.credentialLane?.providerId || target.providerId;
    const credentials = this._providers.getCredentials(credentialProviderId) || {};
    const voice = payload.voice || config.defaultVoice || target.model.defaultVoice;
    const format = normalizeAudioFormat(payload.format || config.defaultFormat || "mp3");

    const runSynthesize = () => adapter.synthesize({
      text,
      voice,
      format,
      speed: payload.speed,
      instructions: payload.instructions,
      provider: target.provider,
      model: target.model,
      credentials,
      fetch: this._fetch,
      signal: payload.signal,
    });

    const providerEntry = this._providers.get?.(target.providerId) || target.provider;
    const output =
      this._localRuntimeScheduler && providerEntry?.providerClass === "local-runtime"
        ? await this._localRuntimeScheduler.schedule(
            {
              anchorKey: resolveLocalRuntimeAnchorKey({
                ...providerEntry,
                id: providerEntry.id || target.providerId,
              }),
              maxConcurrentRequests: providerEntry.runtimePolicy?.maxConcurrentRequests ?? 1,
              allowBackgroundTasks: providerEntry.runtimePolicy?.allowBackgroundTasks ?? true,
              priority: "foreground",
              workload: "speechGeneration",
              signal: payload.signal,
            },
            runSynthesize,
          )
        : await runSynthesize();

    const outFormat = normalizeAudioFormat(output.format || format);
    const outMime = output.mime || AUDIO_FORMAT_MIME[outFormat] || "audio/mpeg";
    const durationMs = Math.max(0, Date.now() - startedAt);

    if (this._generatedDir) {
      fs.mkdirSync(this._generatedDir, { recursive: true });
      const filename = `tts-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${outFormat}`;
      const filePath = path.join(this._generatedDir, filename);
      fs.writeFileSync(filePath, output.buffer);
      return {
        ok: true,
        providerId: target.providerId,
        modelId: target.model.id,
        protocolId,
        ...(output.voice ? { voice: output.voice } : {}),
        format: outFormat,
        mime: outMime,
        bytes: output.buffer.length,
        durationMs,
        filename,
        url: `/api/media/generated/${filename}`,
      };
    }

    this._logger?.warn?.("generatedDir is not configured; returning inline base64 audio payload");
    return {
      ok: true,
      providerId: target.providerId,
      modelId: target.model.id,
      protocolId,
      ...(output.voice ? { voice: output.voice } : {}),
      format: outFormat,
      mime: outMime,
      bytes: output.buffer.length,
      durationMs,
      audioBase64: output.buffer.toString("base64"),
    };
  }
}

function normalizeSpeechGenerationConfigPatch(
  patch: Record<string, unknown>,
  current: SpeechGenerationConfig = { enabled: false },
): SpeechGenerationConfig {
  const body = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
  const next: SpeechGenerationConfig = { ...current };

  if (Object.prototype.hasOwnProperty.call(body, "enabled")) {
    next.enabled = body.enabled === true;
  }

  if (Object.prototype.hasOwnProperty.call(body, "defaultModel")) {
    const value = body.defaultModel;
    if (value === null || value === undefined) {
      delete next.defaultModel;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      const candidate = value as { provider?: unknown; id?: unknown };
      const provider = typeof candidate.provider === "string" ? candidate.provider.trim() : "";
      const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
      if (!provider || !id) {
        throw new Error("speechGeneration.defaultModel requires provider and id");
      }
      next.defaultModel = { provider, id };
    } else {
      throw new Error("speechGeneration.defaultModel must be an object");
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, "defaultVoice")) {
    const value = body.defaultVoice;
    if (value === null || value === undefined || value === "") {
      delete next.defaultVoice;
    } else if (typeof value === "string") {
      next.defaultVoice = value.trim();
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, "defaultFormat")) {
    const value = body.defaultFormat;
    if (value === null || value === undefined || value === "") {
      delete next.defaultFormat;
    } else if (typeof value === "string") {
      next.defaultFormat = normalizeAudioFormat(value);
    }
  }

  return {
    enabled: next.enabled === true,
    ...(next.defaultModel ? { defaultModel: next.defaultModel } : {}),
    ...(next.defaultVoice ? { defaultVoice: next.defaultVoice } : {}),
    ...(next.defaultFormat ? { defaultFormat: next.defaultFormat } : {}),
  };
}
