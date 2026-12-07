/**
 * Built-in Speech Generation (TTS) adapters.
 *
 * Baseline adapter speaks the universal OpenAI Audio Speech protocol
 * (`POST {baseUrl}/audio/speech`), which covers both cloud APIs and local
 * OpenAI-compatible TTS gateways (Kokoro-FastAPI, Fish Speech, GGUF TTS servers).
 */

export const AUDIO_FORMAT_MIME: Record<string, string> = Object.freeze({
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  opus: "audio/opus",
});

export interface SpeechGenerationAdapterInput {
  text: string;
  voice?: string;
  format?: string;
  speed?: number;
  instructions?: string;
  provider?: { id?: string; baseUrl?: string };
  model: { id: string; protocolId?: string; defaultVoice?: string };
  credentials?: { apiKey?: string; baseUrl?: string };
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export interface SpeechGenerationAdapterOutput {
  buffer: Buffer;
  format: string;
  mime: string;
  voice?: string;
}

export interface SpeechGenerationAdapter {
  id: string;
  name: string;
  protocolId: string;
  types: string[];
  synthesize: (input: SpeechGenerationAdapterInput) => Promise<SpeechGenerationAdapterOutput>;
}

const ALLOWED_FORMATS = new Set(Object.keys(AUDIO_FORMAT_MIME));

export function normalizeAudioFormat(raw?: string): string {
  const candidate = String(raw || "mp3").trim().toLowerCase();
  return ALLOWED_FORMATS.has(candidate) ? candidate : "mp3";
}

function resolveFetch(input: SpeechGenerationAdapterInput): typeof globalThis.fetch {
  if (typeof input.fetch === "function") return input.fetch;
  if (typeof globalThis.fetch === "function") return globalThis.fetch.bind(globalThis);
  throw new Error("fetch is unavailable for speech generation adapter");
}

function trimTrailingSlash(value: string | undefined): string {
  return String(value || "").replace(/\/+$/, "");
}

async function readErrorMessage(response: Response, fallbackMessage: string): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return `${fallbackMessage} (${response.status})`;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      const msg = (typeof parsed.error === "object" ? parsed.error?.message : parsed.error)
        || parsed.message
        || text;
      return String(msg);
    } catch {
      return text;
    }
  } catch {
    return `${fallbackMessage} (${response.status})`;
  }
}

export const openaiSpeechGenerationAdapter: SpeechGenerationAdapter = {
  id: "openai",
  name: "OpenAI Audio Speech",
  protocolId: "openai-audio-speech",
  types: ["speechGeneration"],
  async synthesize(input: SpeechGenerationAdapterInput): Promise<SpeechGenerationAdapterOutput> {
    const fetchImpl = resolveFetch(input);
    const baseUrl = trimTrailingSlash(
      input.credentials?.baseUrl || input.provider?.baseUrl || "https://api.openai.com/v1",
    );
    const format = normalizeAudioFormat(input.format);
    const voice = String(input.voice || input.model.defaultVoice || "alloy").trim() || "alloy";
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const apiKey = String(input.credentials?.apiKey || "").trim();
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const bodyPayload: Record<string, unknown> = {
      model: input.model.id,
      input: input.text,
      voice,
      response_format: format,
    };
    if (typeof input.speed === "number" && Number.isFinite(input.speed)) {
      bodyPayload.speed = Math.max(0.25, Math.min(4.0, input.speed));
    }
    if (typeof input.instructions === "string" && input.instructions.trim()) {
      bodyPayload.instructions = input.instructions.trim();
    }

    const response = await fetchImpl(`${baseUrl}/audio/speech`, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyPayload),
      ...(input.signal ? { signal: input.signal } : {}),
    });

    if (!response.ok) {
      throw new Error(await readErrorMessage(response, "OpenAI speech generation failed"));
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (buffer.length === 0) {
      throw new Error("speech generation returned empty audio payload");
    }

    return {
      buffer,
      format,
      mime: AUDIO_FORMAT_MIME[format] || "audio/mpeg",
      voice,
    };
  },
};

export const builtinSpeechGenerationAdapters: SpeechGenerationAdapter[] = [
  openaiSpeechGenerationAdapter,
];
