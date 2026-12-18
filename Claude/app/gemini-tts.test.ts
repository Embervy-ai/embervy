import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  GEMINI_DEFAULT_MODEL, GEMINI_DEFAULT_VOICE, GEMINI_FALLBACK_MODEL, GEMINI_REGISTER_STYLE,
  GEMINI_VOICE_ID_RE, batchGeminiSegments, buildPcm16Wav, chunkSpeechText, extractGenerateContentAudio,
  extractWavPcm, padWavStart, resolveVoiceEngine, splitGeminiSegments, synthesizeGemini, translateInlineSounds,
} from "./gemini-tts";

test("blank voice engines default to ElevenLabs but unknown values fail closed", () => {
  for (const raw of [undefined, "", "  ", "elevenlabs", " ElevenLabs "]) expect(resolveVoiceEngine(raw)).toBe("elevenlabs");
  for (const raw of ["google", "gemini-tts", "other"]) expect(() => resolveVoiceEngine(raw)).toThrow("Invalid VOICE_ENGINE");
  expect(resolveVoiceEngine("  GeMiNi ")).toBe("gemini");
  expect(GEMINI_DEFAULT_MODEL).toBe("gemini-3.8-flash-tts");
  expect(GEMINI_FALLBACK_MODEL).toBe("gemini-3.8-flash-lite-tts");
  expect(GEMINI_DEFAULT_VOICE).toBe("Kore");
  for (const id of ["Kore", "voice_abc123", "test-voice", "a".repeat(64)]) expect(GEMINI_VOICE_ID_RE.test(id)).toBe(true);
  for (const id of ["", "../test", "a/b", "?id", "a.b", "a b", "a".repeat(65)]) expect(GEMINI_VOICE_ID_RE.test(id)).toBe(false);
});

test("registers and inline aliases select only predefined styles", () => {
  expect(GEMINI_REGISTER_STYLE).toEqual({
    normal: "", warm: "", whisper: "very quiet, close, gentle whisper", soft: "soft, low, quiet speaking voice",
    low: "deep, calm, low speaking voice", gentle: "gentle, calm, comforting tone", tired: "tired, slow, calm tone",
    cheerful: "warm, lightly smiling, cheerful tone", amused: "warm and amused with a light chuckle",
  });
  for (const [register, style] of Object.entries(GEMINI_REGISTER_STYLE)) {
    const expected = [{ text: "test", register, style }];
    expect(splitGeminiSegments("test", register)).toEqual(expected);
    expect(splitGeminiSegments(`[${register}] test`, "tired")).toEqual(expected);
  }
  for (const [alias, register] of Object.entries({ whispers: "whisper", whispering: "whisper", softly: "soft", murmurs: "soft", "quietly pleased": "cheerful" })) {
    expect(splitGeminiSegments(`[${alias}] test`)).toEqual(splitGeminiSegments("test", register));
  }
  expect(splitGeminiSegments("[constructor] test", "unknown")).toEqual([{ text: "[constructor] test", register: "normal", style: "" }]);
});

test("sound aliases become inline cues without changing register tags", () => {
  const groups = {
    "short pause": "pause|short pause", "long pause": "long pause", chuckle: "chuckle|chuckles|giggle|giggles",
    laugh: "laugh|laughs|laughter", sigh: "sigh|sighs|exhale|exhales", gasp: "gasp|gasps",
    cough: "cough|coughs", "clear throat": "clear throat|clears throat",
  };
  for (const [sound, tags] of Object.entries(groups)) {
    for (const tag of tags.split("|")) expect(translateInlineSounds(`a [${tag}] b`)).toBe(`a <${sound}> b`);
  }
  expect(translateInlineSounds("[soft][SIGH][other]")).toBe("[soft]<sigh>[other]");
});

test("inline changes isolate batches, merging equal styles and preserving unknown brackets", () => {
  expect(splitGeminiSegments("Delivery [not] confirmed")[0].text).toBe("Delivery [not] confirmed");
  expect(splitGeminiSegments("Delivery [whispers] quietly")).toEqual([
    { text: "Delivery", register: "normal", style: "" },
    { text: "quietly", register: "whisper", style: GEMINI_REGISTER_STYLE.whisper },
  ]);
  const segments = splitGeminiSegments("One [warm] two [other] words. [whispers] Quiet [pause] [whispering] now. [normal] End.", "normal");
  expect(segments).toEqual([
    { text: "One two [other] words.", register: "normal", style: "" },
    { text: "Quiet <short pause> now.", register: "whisper", style: GEMINI_REGISTER_STYLE.whisper },
    { text: "End.", register: "normal", style: "" },
  ]);
  expect(batchGeminiSegments(segments)).toEqual(segments.map(segment => [segment]));
  expect(batchGeminiSegments([segments[0], segments[2]])).toEqual([[segments[0], segments[2]]]);
  expect(splitGeminiSegments("[low] [unknown] [soft]")).toEqual(splitGeminiSegments("[unknown]", "low"));
  expect(splitGeminiSegments("Hello [unknown]!")[0].text).toBe("Hello [unknown]!");
  expect(splitGeminiSegments("**text**", "low", value => value.replaceAll("*", ""))[0].text).toBe("text");
});

test("ElevenLabs chunks preserve all 6,000 characters, including the tail", () => {
  const text = "a".repeat(4799) + "🎵" + "b".repeat(1199);
  const chunks = chunkSpeechText(text, 4800);
  expect(chunks).toHaveLength(2);
  expect(chunks.every(part => part.length <= 4800)).toBe(true);
  expect(chunks.join("")).toBe(text);
  expect(chunks[1].startsWith("🎵")).toBe(true);
});

test("chunking prefers paragraphs, then sentences, words and finally characters", () => {
  expect(chunkSpeechText("First.\n\nNext. Last.", 14)).toEqual(["First.", "Next. Last."]);
  expect(chunkSpeechText("First! Next words", 12)).toEqual(["First!", "Next words"]);
  expect(chunkSpeechText("one two three", 7)).toEqual(["one two", "three"]);
  expect(chunkSpeechText("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
  expect(chunkSpeechText("ab🎵cd", 3)).toEqual(["ab", "🎵c", "d"]);
  expect(chunkSpeechText("abc <short pause> ok", 14)).toEqual(["abc", "<short pause>", "ok"]);
  expect(chunkSpeechText("  ")).toEqual([]);
  expect(() => chunkSpeechText("test", 0)).toThrow();
  const text = "Long sentence. ".repeat(400).trim();
  const batches = batchGeminiSegments(splitGeminiSegments(text, "soft"));
  expect(batches.length).toBeGreaterThan(3);
  for (const batch of batches) {
    expect(batch.reduce((n, item) => n + item.text.length, 0)).toBeLessThanOrEqual(1800);
    expect(batch.every(item => item.style === GEMINI_REGISTER_STYLE.soft)).toBe(true);
  }
  expect(batches.flat().map(item => item.text).join(" ")).toBe(text);
});

describe("mono audio", () => {
  const pcm = Buffer.from([1, 2, 0, 0, 3, 4]);
  test("WAV round trip including odd metadata padding, reordered chunks and truncated input", () => {
    const wav = buildPcm16Wav(pcm, 16000);
    expect(wav.length).toBe(44 + pcm.length);
    expect(wav.readUInt32LE(28)).toBe(32000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(extractWavPcm(wav)).toEqual({ pcm, sampleRate: 16000 });
    const extra = Buffer.from([74, 85, 78, 75, 1, 0, 0, 0, 5, 0]);
    const reordered = Buffer.concat([wav.subarray(0, 12), extra, wav.subarray(36), wav.subarray(12, 36)]);
    reordered.writeUInt32LE(reordered.length - 8, 4);
    expect(extractWavPcm(reordered)).toEqual({ pcm, sampleRate: 16000 });
    expect(extractWavPcm(wav.subarray(0, 45))).toBeNull();
    expect(extractWavPcm(pcm)).toBeNull();
    wav.writeUInt32LE(1000, 40);
    expect(extractWavPcm(wav)).toBeNull();
  });

  test("silence is added only at the edges without shortening pauses", () => {
    const paused = Buffer.concat([pcm, Buffer.alloc(80000), pcm]);
    expect(padWavStart(paused, 24000).equals(Buffer.concat([Buffer.alloc(7200), paused, Buffer.alloc(4800)]))).toBe(true);
    expect(padWavStart(pcm, 1000, 2, 1)).toEqual(Buffer.concat([Buffer.alloc(4), pcm, Buffer.alloc(2)]));
  });

  test("the first candidate may contain camel or snake case audio, WAV or raw PCM", () => {
    const data = pcm.toString("base64");
    const inlineData = { data, mimeType: "audio/L16;codec=pcm;rate=16000" };
    const inline_data = { data, mime_type: "audio/L16;rate=16000" };
    expect(extractGenerateContentAudio({ candidates: [{ content: { parts: [{}, { inlineData }, { inline_data }] } }] }))
      .toEqual({ pcm: Buffer.concat([pcm, pcm]), sampleRate: 16000 });
    const wav = buildPcm16Wav(pcm).toString("base64");
    expect(extractGenerateContentAudio({ candidates: [{ content: { parts: [{ inline_data: { data: wav } }] } }] }))
      .toEqual({ pcm, sampleRate: 24000 });
    expect(extractGenerateContentAudio({ candidates: [{}, { content: { parts: [{ inlineData }] } }] })).toBeNull();
    expect(extractGenerateContentAudio({ candidates: [{ content: { parts: [{ inlineData: { data, mimeType: "image/png" } }] } }] })).toBeNull();
  });
});

test("the server uses Google's Gemini endpoint without an environment override", async () => {
  const source = await Bun.file(join(import.meta.dir, "server.ts")).text();
  expect(source).not.toContain("GEMINI_TTS_BASE_URL");
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    urls.push(String(input));
    return new Response(null, { status: 403 });
  }) as typeof fetch;
  try {
    await synthesizeGemini("test", "normal", { apiKey: "fake" });
    expect(urls).toEqual([`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_DEFAULT_MODEL}:generateContent`]);
  } finally { globalThis.fetch = real; }
});

test("ElevenLabs returns all MP3 chunks in order or fails the entire request", async () => {
  const source = await Bun.file(join(import.meta.dir, "server.ts")).text();
  const helper = source.slice(source.indexOf("async function requestElevenLabs"), source.indexOf('app.post("/api/tts"'));
  const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(helper);
  const texts: string[] = [];
  let rejectAt = 0;
  const request = new Function("fetch", "chunkSpeechText", "ELEVENLABS_KEY", `${compiled}\nreturn requestElevenLabs;`)(
    async (_url: string, init: RequestInit) => {
      texts.push(JSON.parse(String(init.body)).text);
      return new Response(`frame${texts.length}`, { status: texts.length === rejectAt ? 403 : 200 });
    }, chunkSpeechText, "fake",
  );
  const text = "a".repeat(4800) + "b".repeat(4800) + "end";
  expect((await request(text, "test")).toString()).toBe("frame1frame2frame3");
  expect(texts.join("")).toBe(text);
  texts.length = 0;
  rejectAt = 2;
  await expect(request(text, "test")).rejects.toThrow("HTTP 403");
  expect(texts).toHaveLength(2);
});

describe("local generateContent endpoint", () => {
  const apiKey = crypto.randomUUID();
  const requests: { url: string; method: string; key: string | null; type: string | null; body: any }[] = [];
  let statuses: number[];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      requests.push({ url: new URL(req.url).pathname, method: req.method, key: req.headers.get("x-goog-api-key"), type: req.headers.get("content-type"), body: await req.json() });
      const status = statuses.shift() ?? 200;
      if (status === 204) return Response.json({ candidates: [] });
      if (status !== 200) return new Response(`rejected ${apiKey}`, { status });
      const inlineData = { data: Buffer.alloc(32000, requests.length).toString("base64"), mimeType: "audio/L16;rate=16000" };
      return Response.json({ candidates: [{ content: { parts: [{ inlineData }] } }] });
    },
  });
  const options = { baseUrl: `http://127.0.0.1:${server.port}/`, apiKey, retryDelayMs: 1 };
  beforeEach(() => { requests.length = 0; statuses = []; });
  afterAll(() => { server.stop(true); });

  test("plain speech omits metadata; style changes make distinct calls with a single padded WAV", async () => {
    const result = await synthesizeGemini("First [whisper] Second [warm] Third", "normal", options);
    expect(requests).toHaveLength(3);
    expect(requests[0]).toEqual({
      url: `/v1beta/models/${GEMINI_DEFAULT_MODEL}:generateContent`, method: "POST", key: apiKey, type: "application/json",
      body: {
        contents: [{ role: "user", parts: [{ text: "First" }] }],
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { voice: "Kore" } } },
      },
    });
    expect(requests[1].body.contents[0].parts).toEqual([{ text: "Second", speechMetadata: { style: GEMINI_REGISTER_STYLE.whisper } }]);
    expect(requests[2].body.contents[0].parts).toEqual([{ text: "Third" }]);
    if (!result.ok) throw new Error(result.error);
    expect(result.model).toBe(GEMINI_DEFAULT_MODEL);
    expect(result.duration).toBe(3);
    expect(result.sampleRate).toBe(16000);
    expect(extractWavPcm(result.wav)!.pcm.equals(Buffer.concat([
      Buffer.alloc(4800), Buffer.alloc(32000, 1), Buffer.alloc(32000, 2), Buffer.alloc(32000, 3), Buffer.alloc(3200),
    ]))).toBe(true);
  });

  test("a server error retries the same request exactly once", async () => {
    statuses = [503, 200];
    const result = await synthesizeGemini("test", "soft", { ...options, voice: "voice_test", model: "custom/model" });
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0].url).toBe("/v1beta/models/custom%2Fmodel:generateContent");
    expect(requests[0].body.generationConfig.speechConfig.voiceConfig.voice).toBe("voice_test");
    statuses = [500, 502];
    expect(await synthesizeGemini("test", "normal", options)).toEqual({ ok: false, error: "Gemini TTS: HTTP 502" });
    expect(requests).toHaveLength(4);
  });

  test("rate limiting switches the current and remaining batches to Flash Lite", async () => {
    statuses = [200, 429, 200, 200];
    const result = await synthesizeGemini("one [low] two [normal] three", "normal", { ...options, fallbackModel: GEMINI_FALLBACK_MODEL });
    expect(result).toMatchObject({ ok: true, model: GEMINI_FALLBACK_MODEL, duration: 3 });
    expect(requests.map(r => r.url)).toEqual([GEMINI_DEFAULT_MODEL, GEMINI_DEFAULT_MODEL, GEMINI_FALLBACK_MODEL, GEMINI_FALLBACK_MODEL].map(m => `/v1beta/models/${m}:generateContent`));
    expect(requests[1].body).toEqual(requests[2].body);
  });

  test("no repeated rate-limit fallback, provider error detail or empty audio success", async () => {
    for (const fallbackModel of [undefined, GEMINI_DEFAULT_MODEL, GEMINI_FALLBACK_MODEL]) {
      requests.length = 0;
      statuses = [429, 429];
      expect(await synthesizeGemini("test", "normal", { ...options, fallbackModel })).toEqual({ ok: false, error: "Gemini TTS: HTTP 429" });
      expect(requests).toHaveLength(fallbackModel === GEMINI_FALLBACK_MODEL ? 2 : 1);
    }
    statuses = [403, 204];
    for (const status of [403, 204]) {
      const result = await synthesizeGemini("test", "normal", options);
      if (result.ok) throw new Error("Expected a synthesis error");
      expect(result.error).not.toContain(apiKey);
      expect(result.error).toContain(status === 403 ? "403" : "audio");
    }
    const failure = await synthesizeGemini("test", "normal", { ...options, baseUrl: `invalid:${apiKey}` });
    expect(failure.ok).toBe(false);
    expect(JSON.stringify(failure)).not.toContain(apiKey);
  });

  test("invalid input never reaches a provider", async () => {
    expect((await synthesizeGemini("[normal] [whispers]", "normal", options)).ok).toBe(false);
    expect((await synthesizeGemini("test", "normal", { ...options, apiKey: "" })).ok).toBe(false);
    expect((await synthesizeGemini("test", "normal", { ...options, voice: "../test" })).ok).toBe(false);
    expect(requests).toHaveLength(0);
  });
});

test("voice routes, bridge and integration suites transpile without loading their dependencies", async () => {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const preload = await Bun.file(join(import.meta.dir, "test-gemini-fetch-preload.ts")).text();
  expect(transpiler.transformSync(preload)).toContain("https://generativelanguage.googleapis.com");
  for (const file of ["server.ts", "gemini-tts-server.test.ts", "mcp.ts", "reply-delivery.test.ts"]) {
    const source = await Bun.file(join(import.meta.dir, file)).text();
    expect(transpiler.transformSync(source)).toContain("/api/internal/voice-broadcast");
  }
});
