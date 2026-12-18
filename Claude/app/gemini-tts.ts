export const GEMINI_DEFAULT_MODEL = "gemini-3.8-flash-tts";
export const GEMINI_FALLBACK_MODEL = "gemini-3.8-flash-lite-tts";
export const GEMINI_DEFAULT_VOICE = "Kore";
export const GEMINI_VOICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function resolveVoiceEngine(raw?: string): "gemini" | "elevenlabs" {
  const engine = raw?.trim().toLowerCase();
  if (!engine || engine === "elevenlabs") return "elevenlabs";
  if (engine === "gemini") return "gemini";
  throw new Error("Invalid VOICE_ENGINE: expected elevenlabs or gemini");
}

export const GEMINI_REGISTER_STYLE = {
  normal: "",
  warm: "",
  whisper: "very quiet, close, gentle whisper",
  soft: "soft, low, quiet speaking voice",
  low: "deep, calm, low speaking voice",
  gentle: "gentle, calm, comforting tone",
  tired: "tired, slow, calm tone",
  cheerful: "warm, lightly smiling, cheerful tone",
  amused: "warm and amused with a light chuckle",
} as const;

type Register = keyof typeof GEMINI_REGISTER_STYLE;
export type GeminiSegment = { text: string; register: Register; style: string };
const aliases = new Map<string, Register>([
  ["whispers", "whisper"], ["whispering", "whisper"], ["softly", "soft"],
  ["murmurs", "soft"], ["quietly pleased", "cheerful"],
]);

function registerName(tag: string): Register | undefined {
  const name = tag.trim().toLowerCase();
  return Object.hasOwn(GEMINI_REGISTER_STYLE, name) ? name as Register : aliases.get(name);
}

const sounds = new Map<string, string>();
for (const [sound, tags] of Object.entries({
  "short pause": ["pause", "short pause"],
  "long pause": ["long pause"],
  chuckle: ["chuckle", "chuckles", "giggle", "giggles"],
  laugh: ["laugh", "laughs", "laughter"],
  sigh: ["sigh", "sighs", "exhale", "exhales"],
  gasp: ["gasp", "gasps"],
  cough: ["cough", "coughs"],
  "clear throat": ["clear throat", "clears throat"],
})) {
  for (const tag of tags) sounds.set(tag, `<${sound}>`);
}

const soundCues = [...new Set(sounds.values())];
const inlineTag = /\[([^\[\]]*)\]/g;
export function translateInlineSounds(text: string): string {
  return text.replace(inlineTag, (match, tag) => sounds.get(tag.trim().toLowerCase()) ?? match);
}

export function splitGeminiSegments(text: string, defaultRegister = "normal", clean?: (text: string) => string): GeminiSegment[] {
  const segments: GeminiSegment[] = [];
  let register = registerName(defaultRegister) ?? "normal";
  function append(raw: string) {
    const value = (clean ? clean(raw) : raw).trim();
    if (!value) return;
    const style = GEMINI_REGISTER_STYLE[register];
    const last = segments.at(-1);
    if (last?.style === style) {
      last.text += /^[,.!?;:]/.test(value) ? value : ` ${value}`;
    } else {
      segments.push({ text: value, register, style });
    }
  }

  const speech = translateInlineSounds(text);
  let start = 0;
  for (const match of speech.matchAll(inlineTag)) {
    const next = registerName(match[1]);
    if (!next) continue;
    append(speech.slice(start, match.index));
    register = next;
    start = match.index! + match[0].length;
  }
  append(speech.slice(start));
  return segments;
}

export function chunkSpeechText(text: string, maxChars = 1800): string[] {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new RangeError("Invalid speech chunk size");
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars + 1);
    let end = 0;
    for (const boundary of [/\n\s*\n/g, /[.!?…]["'”’)]*(?=\s)/g, /\s/g]) {
      for (const match of window.matchAll(boundary)) {
        const cut = match.index! + match[0].trimEnd().length;
        if (cut <= maxChars) end = cut;
      }
      if (end) break;
    }
    if (!end) end = maxChars;
    // Keep sound cues and surrogate pairs intact when cutting a long run.
    const open = window.lastIndexOf("<", end - 1);
    if (open >= 0) {
      const cue = soundCues.find(value => rest.startsWith(value, open));
      if (cue && open + cue.length > end) end = open || Math.min(cue.length, maxChars);
    }
    if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end = end > 1 ? end - 1 : 2;
    chunks.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function batchGeminiSegments(segments: GeminiSegment[], maxChars = 1800): GeminiSegment[][] {
  const batches: GeminiSegment[][] = [];
  let size = 0;
  for (const segment of segments) {
    for (const text of chunkSpeechText(segment.text, maxChars)) {
      const batch = batches.at(-1);
      // A style can affect every part of a single request.
      if (!batch || batch[0].style !== segment.style || size + text.length > maxChars) {
        batches.push([{ ...segment, text }]);
        size = text.length;
      } else {
        batch.push({ ...segment, text });
        size += text.length;
      }
    }
  }
  return batches;
}

type Audio = { pcm: Buffer; sampleRate: number };

export function extractWavPcm(wav: Buffer): Audio | null {
  if (wav.length < 12 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") return null;
  const end = wav.readUInt32LE(4) + 8;
  if (end > wav.length) return null;
  let sampleRate = 0;
  let pcm: Buffer | undefined;
  for (let offset = 12; offset + 8 <= end;) {
    const type = wav.toString("ascii", offset, offset + 4);
    const length = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + length > end) return null;
    if (type === "fmt ") {
      if (length < 16 || wav.readUInt16LE(start) !== 1 || wav.readUInt16LE(start + 2) !== 1 || wav.readUInt16LE(start + 14) !== 16) return null;
      sampleRate = wav.readUInt32LE(start + 4);
    } else if (type === "data") {
      pcm = wav.subarray(start, start + length);
    }
    offset = start + length + (length & 1);
  }
  return pcm?.length && pcm.length % 2 === 0 && sampleRate ? { pcm, sampleRate } : null;
}

export function buildPcm16Wav(pcm: Buffer, sampleRate = 24000): Buffer {
  if (pcm.length % 2 || !Number.isInteger(sampleRate) || sampleRate <= 0) throw new RangeError("Invalid mono PCM16 audio");
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function padWavStart(pcm: Buffer, sampleRate: number, leadMs = 150, trailMs = 100): Buffer {
  const silence = (ms: number) => Buffer.alloc(Math.round(sampleRate * ms / 1000) * 2);
  return Buffer.concat([silence(leadMs), pcm, silence(trailMs)]);
}

type InlineAudio = { data?: string; mimeType?: string; mime_type?: string };
type AudioResponse = { candidates?: { content?: { parts?: { inlineData?: InlineAudio; inline_data?: InlineAudio }[] } }[] };

export function extractGenerateContentAudio(json: AudioResponse): Audio | null {
  const parts = json?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return null;
  const buffers: Buffer[] = [];
  let sampleRate = 0;
  for (const part of parts) {
    const inline = part?.inlineData ?? part?.inline_data;
    if (!inline || typeof inline.data !== "string") continue;
    const bytes = Buffer.from(inline.data, "base64");
    const mime = inline.mimeType ?? inline.mime_type ?? "";
    let audio: Audio | null;
    if (bytes.toString("ascii", 0, 4) === "RIFF") {
      audio = extractWavPcm(bytes);
    } else if (/^audio\/L16(?:;|$)/i.test(mime)) {
      const rate = /;\s*rate=(\d+)\s*(?:;|$)/i.exec(mime);
      audio = { pcm: bytes, sampleRate: rate ? Number(rate[1]) : 24000 };
    } else continue;
    if (!audio || !audio.pcm.length || audio.pcm.length % 2 || !audio.sampleRate || audio.sampleRate > 384000) return null;
    if (sampleRate && sampleRate !== audio.sampleRate) return null;
    sampleRate = audio.sampleRate;
    buffers.push(audio.pcm);
  }
  return sampleRate ? { pcm: Buffer.concat(buffers), sampleRate } : null;
}

export type GeminiOptions = {
  apiKey: string;
  voice?: string;
  model?: string;
  fallbackModel?: string;
  baseUrl?: string;
  retryDelayMs?: number;
};
type GeminiResult =
  | { ok: true; wav: Buffer; duration: number; sampleRate: number; model: string }
  | { ok: false; error: string };

export async function synthesizeGemini(text: string, register: string, options: GeminiOptions): Promise<GeminiResult> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) return { ok: false, error: "no Gemini API key" };
  const voice = options.voice?.trim() || GEMINI_DEFAULT_VOICE;
  if (!GEMINI_VOICE_ID_RE.test(voice)) return { ok: false, error: "Invalid Gemini voice_id" };
  const base = options.baseUrl?.trim().replace(/\/+$/, "") || "https://generativelanguage.googleapis.com";
  let model = options.model?.trim() || GEMINI_DEFAULT_MODEL;
  const fallback = options.fallbackModel?.trim();
  const batches = batchGeminiSegments(splitGeminiSegments(text, register));
  if (!batches.length) return { ok: false, error: "no speakable text" };

  const buffers: Buffer[] = [];
  let sampleRate = 0;
  try {
    const signal = AbortSignal.timeout(110_000);
    for (const batch of batches) {
      const parts = batch.map(({ text, style }) => style ? { text, speechMetadata: { style } } : { text });
      const body = JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { voice } } },
      });
      let retried = false;
      for (;;) {
        const response = await fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: "POST", redirect: "error", signal,
          headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
          body,
        });
        if (!response.ok) {
          await response.body?.cancel();
          if (response.status >= 500 && response.status < 600 && !retried) {
            retried = true;
            await new Promise(resolve => setTimeout(resolve, options.retryDelayMs ?? 600));
            continue;
          }
          if (response.status === 429 && fallback && fallback !== model) {
            model = fallback;
            continue;
          }
          return { ok: false, error: `Gemini TTS: HTTP ${response.status}` };
        }
        const audio = extractGenerateContentAudio(await response.json() as AudioResponse);
        if (!audio) return { ok: false, error: "Gemini TTS: empty or invalid audio" };
        if (sampleRate && sampleRate !== audio.sampleRate) return { ok: false, error: "Gemini TTS: inconsistent sample rates" };
        sampleRate = audio.sampleRate;
        buffers.push(audio.pcm);
        break;
      }
    }
    const pcm = padWavStart(Buffer.concat(buffers), sampleRate);
    const duration = Math.max(1, Math.round(pcm.length / (sampleRate * 2)));
    return { ok: true, wav: buildPcm16Wav(pcm, sampleRate), duration, sampleRate, model };
  } catch {
    // Transport errors and provider responses may contain credentials.
    return { ok: false, error: "Gemini TTS request failed" };
  }
}
