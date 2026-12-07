import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { inferMediaProtocolId } from "../core/media-protocols.ts";
import {
  LocalRuntimeScheduler,
  resolveLocalRuntimeAnchorKey,
} from "../core/local-runtime-scheduler.ts";
import { SpeechGenerationService } from "../core/speech-generation-service.ts";
import { JudgeClient } from "../core/judge-client.ts";
import { PreferencesManager } from "../core/preferences-manager.ts";
import { createMediaRoute } from "../server/routes/media.ts";
import { createJudgeRoute } from "../server/routes/judge.ts";
import { classifyHttpRoute } from "../server/http/route-security.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("media-protocols speechGeneration & speechRecognition inference", () => {
  it("infers openai-audio-speech for openai tts models and openai-compatible user/plugin gateways", () => {
    expect(inferMediaProtocolId("openai", "speechGeneration", "tts-1")).toBe("openai-audio-speech");
    expect(inferMediaProtocolId("openai", "speech_generation", "gpt-4o-mini-tts")).toBe("openai-audio-speech");
    expect(
      inferMediaProtocolId("kokoro-local", "speechGeneration", "kokoro-v1", {
        api: "openai-completions",
        sourceKind: "plugin",
      }),
    ).toBe("openai-audio-speech");
    expect(
      inferMediaProtocolId("custom-tts", "speech_generation", "fish-speech-1.5", {
        api: "openai-responses",
        sourceKind: "user",
      }),
    ).toBe("openai-audio-speech");
  });

  it("infers openai-audio-transcriptions for openai-compatible user/plugin STT gateways", () => {
    expect(
      inferMediaProtocolId("whisper-local", "speechRecognition", "whisper-large-v3", {
        api: "openai-completions",
        sourceKind: "plugin",
      }),
    ).toBe("openai-audio-transcriptions");
  });
});

describe("SpeechGenerationService & local-runtime concurrency", () => {
  it("synthesizes speech via universal OpenAI /v1/audio/speech adapter and saves to generatedDir", async () => {
    const root = createTempDir("katsura-tts-");
    const generatedDir = path.join(root, "generated");
    const prefs = new PreferencesManager({ userDir: root, agentsDir: path.join(root, "agents") });

    const seenRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: typeof globalThis.fetch = async (url, init) => {
      seenRequests.push({
        url: String(url),
        headers: (init?.headers as Record<string, string>) || {},
        body: JSON.parse(String(init?.body || "{}")),
      });
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    };

    const providerRegistry = {
      get: (id: string) => (id === "openai" ? { id: "openai", providerId: "openai", baseUrl: "https://api.openai.com/v1" } : null),
      getMediaProviders: () => [
        {
          providerId: "openai",
          displayName: "OpenAI",
          baseUrl: "https://api.openai.com/v1",
          models: [{ id: "tts-1", name: "TTS-1", protocolId: "openai-audio-speech" }],
        },
      ],
      getMediaProviderCredentialStatus: () => ({ hasCredentials: true }),
      getCredentials: () => ({ apiKey: "sk-test", baseUrl: "https://api.openai.com/v1" }),
      resolveMediaModel: () => ({
        providerId: "openai",
        provider: { id: "openai", providerId: "openai", baseUrl: "https://api.openai.com/v1" },
        model: { id: "tts-1", protocolId: "openai-audio-speech" },
      }),
    };

    const service = new SpeechGenerationService({
      providerRegistry,
      preferences: prefs,
      generatedDir,
      fetch: mockFetch,
    });

    const listed = service.listProviders();
    expect(Object.keys(listed.providers)).toEqual(["openai"]);

    await expect(service.generateSpeech({ text: "Blocked while disabled" })).rejects.toThrow(
      "speech generation is disabled",
    );

    const saved = service.setConfig({
      enabled: true,
      defaultModel: { provider: "openai", id: "tts-1" },
      defaultVoice: "nova",
      defaultFormat: "mp3",
    });
    expect(saved.enabled).toBe(true);
    expect(saved.defaultModel).toEqual({ provider: "openai", id: "tts-1" });

    const result = await service.generateSpeech({ text: "Hello OpenKatsura" });
    expect(result.ok).toBe(true);
    expect(result.format).toBe("mp3");
    expect(result.mime).toBe("audio/mpeg");
    expect(result.bytes).toBe(4);
    expect(result.filename).toMatch(/^tts-.*\.mp3$/);
    expect(result.url).toBe(`/api/media/generated/${result.filename}`);
    expect(fs.existsSync(path.join(generatedDir, result.filename!))).toBe(true);

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0].url).toBe("https://api.openai.com/v1/audio/speech");
    expect(seenRequests[0].headers.Authorization).toBe("Bearer sk-test");
    expect(seenRequests[0].body).toMatchObject({
      model: "tts-1",
      input: "Hello OpenKatsura",
      voice: "nova",
      response_format: "mp3",
    });
  });

  it("supports plugin-registered custom TTS adapters and schedules local-runtime providers on shared hardware anchor", async () => {
    const root = createTempDir("katsura-tts-local-");
    const prefs = new PreferencesManager({ userDir: root, agentsDir: path.join(root, "agents") });
    const scheduler = new LocalRuntimeScheduler();

    const timeline: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const localProvider = {
      id: "kokoro-local",
      providerId: "kokoro-local",
      providerClass: "local-runtime",
      baseUrl: "http://127.0.0.1:8880/v1",
      runtimePolicy: {
        maxConcurrentRequests: 1,
        allowBackgroundTasks: true,
        hardwareAnchor: "local-gpu-0",
      },
      models: [{ id: "kokoro-v1", protocolId: "custom-kokoro-tts" }],
    };

    const providerRegistry = {
      get: () => localProvider,
      getMediaProviders: () => [localProvider],
      getMediaProviderCredentialStatus: () => ({ hasCredentials: true }),
      getCredentials: () => ({}),
      resolveMediaModel: () => ({
        providerId: "kokoro-local",
        provider: localProvider,
        model: localProvider.models[0],
      }),
    };

    const service = new SpeechGenerationService({
      providerRegistry,
      preferences: prefs,
      localRuntimeScheduler: scheduler,
    });

    service.registerAdapter({
      id: "kokoro-plugin",
      name: "Kokoro Plugin Adapter",
      protocolId: "custom-kokoro-tts",
      types: ["speechGeneration"],
      async synthesize({ text }) {
        timeline.push(`tts-start:${text}`);
        return {
          buffer: Buffer.from("RIFF"),
          format: "wav",
          mime: "audio/wav",
          voice: "af_heart",
        };
      },
    });
    service.setConfig({ enabled: true });

    // Occupy the same hardware anchor with a simulated local LLM task
    const llmTask = scheduler.schedule(
      {
        anchorKey: resolveLocalRuntimeAnchorKey(localProvider),
        maxConcurrentRequests: 1,
        priority: "foreground",
        workload: "chat",
      },
      async () => {
        timeline.push("llm-start");
        await firstGate;
        timeline.push("llm-end");
        return "done";
      },
    );

    const ttsTask = service.generateSpeech({
      providerId: "kokoro-local",
      modelId: "kokoro-v1",
      text: "queued-audio",
      format: "wav",
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(timeline).toEqual(["llm-start"]);

    releaseFirst();
    const [, ttsResult] = await Promise.all([llmTask, ttsTask]);
    expect(timeline).toEqual(["llm-start", "llm-end", "tts-start:queued-audio"]);
    expect(ttsResult.format).toBe("wav");
    expect(ttsResult.mime).toBe("audio/wav");
    expect(ttsResult.audioBase64).toBe(Buffer.from("RIFF").toString("base64"));
  });
});

describe("TTS media routes, audio MIME delivery, and Judge config routes", () => {
  it("serves audio MIME types for mp3/wav/ogg/flac/opus and enforces settings.write on PUT /media/tts/config", async () => {
    const root = createTempDir("katsura-media-route-");
    const generatedDir = path.join(root, "generated");
    fs.mkdirSync(generatedDir, { recursive: true });

    const formats: Array<[string, string]> = [
      ["sample.mp3", "audio/mpeg"],
      ["sample.wav", "audio/wav"],
      ["sample.ogg", "audio/ogg"],
      ["sample.flac", "audio/flac"],
      ["sample.opus", "audio/opus"],
    ];
    for (const [name] of formats) {
      fs.writeFileSync(path.join(generatedDir, name), Buffer.from("audio-bytes"));
    }

    const prefs = new PreferencesManager({ userDir: root, agentsDir: path.join(root, "agents") });
    const ttsService = new SpeechGenerationService({
      providerRegistry: {
        getMediaProviders: () => [
          {
            providerId: "openai",
            models: [{ id: "tts-1", protocolId: "openai-audio-speech" }],
          },
        ],
        getMediaProviderCredentialStatus: () => ({ hasCredentials: true }),
        getCredentials: () => ({ apiKey: "sk-test" }),
        resolveMediaModel: () => ({
          providerId: "openai",
          provider: { providerId: "openai", baseUrl: "https://api.openai.com/v1" },
          model: { id: "tts-1", protocolId: "openai-audio-speech" },
        }),
      },
      preferences: prefs,
      generatedDir,
    });

    const engine = {
      media: {
        generatedFilePath: (filename: string) => path.join(generatedDir, filename),
      },
      speechGeneration: ttsService,
    };

    const app = new Hono();
    app.use("*", async (c, next) => {
      const scopesHeader = c.req.header("x-test-scopes");
      if (scopesHeader !== undefined) {
        c.set("authPrincipal" as never, {
          kind: "token",
          scopes: scopesHeader ? scopesHeader.split(",") : [],
        } as never);
      }
      await next();
    });
    app.route("/api", createMediaRoute(engine));

    for (const [name, expectedMime] of formats) {
      const res = await app.request(`/api/media/generated/${name}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(expectedMime);
    }

    const denied = await app.request("/api/media/tts/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.read" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(denied.status).toBe(403);

    const okRes = await app.request("/api/media/tts/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.write" },
      body: JSON.stringify({ enabled: true, defaultModel: { provider: "openai", id: "tts-1" } }),
    });
    expect(okRes.status).toBe(200);
    const okData = await okRes.json();
    expect(okData.config).toMatchObject({ enabled: true, defaultModel: { provider: "openai", id: "tts-1" } });

    expect(classifyHttpRoute({ method: "POST", path: "/api/media/tts/generate" })).toEqual({ kind: "scope", scope: "chat" });
    expect(classifyHttpRoute({ method: "GET", path: "/api/media/tts/providers" })).toEqual({ kind: "scope", scope: "settings.read" });
    expect(classifyHttpRoute({ method: "PUT", path: "/api/media/tts/config" })).toEqual({ kind: "scope", scope: "settings.write" });
    expect(classifyHttpRoute({ method: "GET", path: "/api/judge/models" })).toEqual({ kind: "scope", scope: "settings.read" });
    expect(classifyHttpRoute({ method: "PUT", path: "/api/judge/config" })).toEqual({ kind: "scope", scope: "settings.write" });
  });

  it("persists default judge model via PUT /judge/config and uses it in JudgeClient.classify()", async () => {
    const root = createTempDir("katsura-judge-config-");
    const prefs = new PreferencesManager({ userDir: root, agentsDir: path.join(root, "agents") });
    const judgeClient = new JudgeClient({
      getDefaultModel: () => prefs.getJudgeConfig().defaultModel || null,
    });

    judgeClient.registerModel({
      id: "judge-a",
      provider: "prov-a",
      name: "Judge A",
      handler: async () => ({ label: "pass", score: 0.8 }),
    });
    judgeClient.registerModel({
      id: "judge-b",
      provider: "prov-b",
      name: "Judge B",
      handler: async () => ({ label: "pass", score: 0.95 }),
    });

    const engine = {
      judgeClient,
      getJudgeConfig: () => prefs.getJudgeConfig(),
      setJudgeConfig: (cfg: { defaultModel?: { provider: string; id: string } | null }) => prefs.setJudgeConfig(cfg),
    };
    const app = new Hono();
    app.use("*", async (c, next) => {
      const scopesHeader = c.req.header("x-test-scopes");
      if (scopesHeader !== undefined) {
        c.set("authPrincipal" as never, {
          kind: "token",
          scopes: scopesHeader ? scopesHeader.split(",") : [],
        } as never);
      }
      await next();
    });
    app.route("/api", createJudgeRoute(engine));

    // Scope guard
    const forbidden = await app.request("/api/judge/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.read" },
      body: JSON.stringify({ defaultModel: { provider: "prov-b", id: "judge-b" } }),
    });
    expect(forbidden.status).toBe(403);

    // Unknown model rejected
    const badModel = await app.request("/api/judge/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.write" },
      body: JSON.stringify({ defaultModel: { provider: "prov-x", id: "missing" } }),
    });
    expect(badModel.status).toBe(400);

    // Save Judge B as default
    const saved = await app.request("/api/judge/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.write" },
      body: JSON.stringify({ defaultModel: { provider: "prov-b", id: "judge-b" } }),
    });
    expect(saved.status).toBe(200);

    const listed = await (await app.request("/api/judge/models")).json();
    expect(listed.count).toBe(2);
    expect(listed.defaultModel).toEqual({ provider: "prov-b", id: "judge-b" });

    // Classify without explicit model should route to Judge B
    const classified = await judgeClient.classify({ input: "test input" });
    expect(classified.ok).toBe(true);
    if (classified.ok) {
      expect(classified.provider).toBe("prov-b");
      expect(classified.model).toBe("judge-b");
      expect(classified.score).toBe(0.95);
    }
  });
});
