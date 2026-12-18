import { afterAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractWavPcm } from "./gemini-tts";
import { startTestApp } from "./test-app-start";

const token = crypto.randomUUID();
const key = crypto.randomUUID();
const rate = 16000;
const pcm = Buffer.alloc(rate * 2 * 4, 17);
const hits: { path: string; key: string | null; body: any }[] = [];
let rejectSpeech = false;
const provider = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    hits.push({ path: new URL(req.url).pathname, key: req.headers.get("x-goog-api-key"), body: await req.json() });
    if (rejectSpeech) return new Response(key, { status: 403 });
    const inlineData = { mimeType: `audio/L16;rate=${rate}`, data: pcm.toString("base64") };
    return Response.json({ candidates: [{ content: { parts: [{ inlineData }] } }] });
  },
});
afterAll(() => { provider.stop(true); });

const broadcast = "/api/internal/voice-broadcast";
async function withApp(apiKey: string, run: (request: (path: string, body?: unknown) => Promise<Response>, data: string) => Promise<void>, engine = "gemini") {
  const dir = mkdtempSync(join(tmpdir(), "gemini-tts-"));
  const data = join(dir, "data");
  hits.length = 0;
  rejectSpeech = false;
  try {
    const { proc, cookie, base } = await startTestApp({
      cwd: dir,
      cmd: [process.execPath, `--preload=${join(import.meta.dir, "test-gemini-fetch-preload.ts")}`, join(import.meta.dir, "server.ts")],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, TMUX_TMPDIR: dir,
        EMBERVY_APP_DATA_DIR: data, EMBERVY_TERMINAL_PANEL: "0",
        EMBERVY_TMUX_SESSION: "voice-test-no-session", INTERNAL_API_TOKEN: token,
        APP_SESSION_SECRET: crypto.randomUUID(), ELEVENLABS_API_KEY: "test-only",
        VOICE_ENGINE: engine, GEMINI_API_KEY: apiKey, GEMINI_VOICE_ID: "voice_test",
        GEMINI_TTS_MODEL: "test-model", TEST_GEMINI_PORT: String(provider.port),
      },
    });
    try {
      await run((path, body) => fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          ...(path === broadcast ? { authorization: `Bearer ${token}` } : { cookie }),
        },
        body: JSON.stringify(body),
      }), data);
    } finally {
      proc.kill();
      await proc.exited;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Gemini serves WAV, stores voice messages and never switches to ElevenLabs", async () => {
  await withApp(key, async (request, data) => {
    for (const voice_id of ["../escape", "a/b", "a?b", 42, "x".repeat(65)]) {
      const invalid = await request("/api/tts", { text: "test", voice_id });
      expect(invalid.status).toBe(400);
      expect((await invalid.json()).error).toContain("voice_id");
    }
    expect((await request(broadcast, { id: "../escape", text: "test" })).status).toBe(400);
    expect(hits).toHaveLength(0);

    const tts = await request("/api/tts", { text: "**Hello**", voice_id: "voice_test-2" });
    expect(tts.status).toBe(200);
    expect(tts.headers.get("content-type")).toBe("audio/wav");
    const sample = Buffer.from(await tts.arrayBuffer());
    expect(extractWavPcm(sample)?.sampleRate).toBe(rate);
    expect(hits[0].path).toBe("/v1beta/models/test-model:generateContent");
    expect(hits[0].key).toBe(key);
    expect(hits[0].body.contents[0].parts).toEqual([{ text: "Hello" }]);
    expect(hits[0].body.generationConfig.speechConfig.voiceConfig.voice).toBe("voice_test-2");

    const id = "test-voice";
    const audio_url = `/api/images/${id}.wav`;
    const text = "**Quiet**";
    const reply = await request(broadcast, { id, text, register: "whisper" });
    expect(reply.status).toBe(200);
    expect(hits).toHaveLength(2);
    expect(hits[1].body.contents[0].parts).toEqual([{ text: "Quiet", speechMetadata: { style: "very quiet, close, gentle whisper" } }]);
    expect(hits[1].body.generationConfig.speechConfig.voiceConfig.voice).toBe("voice_test");
    const wav = readFileSync(join(data, "images", `${id}.wav`));
    expect(existsSync(join(data, "images", `${id}.mp3`))).toBe(false);
    const audio = extractWavPcm(wav)!;
    const duration = Math.round(audio.pcm.length / (2 * audio.sampleRate));
    expect(duration).toBe(4);
    expect(await reply.json()).toEqual({ ok: true, id, audio_url, duration });
    const outbox = readFileSync(join(data, "outbox.jsonl"), "utf8").trim();
    expect(JSON.parse(outbox)).toMatchObject({ type: "voice", id, text, audio_url, duration });
    const image = await request(audio_url);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("audio/wav");
    expect(Buffer.from(await image.arrayBuffer()).equals(wav)).toBe(true);

    rejectSpeech = true;
    const failed = await request(broadcast, { text: "test", id: "rejected" });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "Gemini TTS: HTTP 403" });
    expect(hits).toHaveLength(3);
    expect(readFileSync(join(data, "outbox.jsonl"), "utf8").trim()).toBe(outbox);

    const archived = { id: "archived", type: "voice", text, ts: new Date().toISOString() };
    writeFileSync(join(data, "images", "archived.wav"), wav);
    appendFileSync(join(data, "outbox.jsonl"), JSON.stringify(archived) + "\n");
    const history = await request("/api/messages");
    expect(history.status).toBe(200);
    const messages = await history.json() as { id: string; audio_url?: string }[];
    expect(messages.find(message => message.id === archived.id)?.audio_url).toBe("/api/images/archived.wav");
  });
}, 40_000);

test("an invalid engine fails on both routes before provider selection", async () => {
  await withApp(key, async (request) => {
    for (const path of ["/api/tts", broadcast]) {
      const res = await request(path, { text: "test" });
      expect(res.status).toBe(500);
      expect((await res.json()).error).toContain("Invalid VOICE_ENGINE");
    }
    expect(hits).toHaveLength(0);
  }, "gemini-tts");
}, 40_000);

test("missing Gemini credentials fail on both routes before contacting a provider", async () => {
  await withApp("", async (request) => {
    expect((await request("/api/tts", { voice_id: "../invalid", text: "test" })).status).toBe(400);
    for (const path of ["/api/tts", broadcast]) {
      const res = await request(path, { text: "test" });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "no Gemini API key" });
    }
    expect(hits).toHaveLength(0);
  });
}, 40_000);
