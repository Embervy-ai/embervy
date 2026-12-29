import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startTestApp } from "./test-app-start";
const viaTunnel = { "cf-ray": "test-ray", "cf-connecting-ip": "203.0.113.9" };

async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val) return val;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function startApp(extraEnv: Record<string, string>, existingDir?: string) {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), "voice-hear-"));
  const { base, proc, cookie } = await startTestApp({
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      EMBERVY_STRINGS_LOCAL: process.env.EMBERVY_STRINGS_LOCAL!,
      EMBERVY_APP_HOST: "127.0.0.1",
      EMBERVY_APP_DATA_DIR: join(dir, "data"),
      EMBERVY_TERMINAL_PANEL: "0",
      EMBERVY_TMUX_SESSION: "voice-hear-no-such-session",
      APP_PASSWORD: "voice-password",
      APP_SESSION_SECRET: "voice-session-secret-for-tests",
      ...extraEnv,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const inbox = () => existsSync(join(dir, "data", "inbox.jsonl"))
    ? readFileSync(join(dir, "data", "inbox.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const images = () => existsSync(join(dir, "data", "images")) ? readdirSync(join(dir, "data", "images")) : [];
  const stop = async (keepDir = false) => {
    proc.kill();
    await proc.exited;
    if (!keepDir) rmSync(dir, { recursive: true, force: true });
  };
  return { dir, base, cookie, inbox, images, stop };
}

function fakeEars(answer: (body: { path: string; prompt?: string }) => Response | Promise<Response>) {
  const seen: Array<{ path: string; prompt?: string; deadline_s?: number; keys: string[]; existed: boolean }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json() as { path: string; prompt?: string; deadline_s?: number };
      seen.push({ path: body.path, prompt: body.prompt, deadline_s: body.deadline_s, keys: Object.keys(body).sort(), existed: existsSync(body.path) });
      return answer(body);
    },
  });
  return { url: `http://127.0.0.1:${server.port}/hear`, seen, stop: () => server.stop(true) };
}

const voiceForm = (size: number) => {
  const form = new FormData();
  form.append("audio", new Blob([new Uint8Array(size)], { type: "audio/webm" }), "voice.webm");
  form.append("duration", "4");
  return form;
};

test("voice message: heard with sounds and tone, prompt passed, tap refused, page marked", async () => {
  const ears = fakeEars(() => Response.json({ text: "Yes, great.", woven: "[tone: dry]\n*laughs* Yes, great." }));
  const app = await startApp({ EMBERVY_HEAR_URL: ears.url, EMBERVY_HEAR_PROMPT: "Names: Ada, Bo.", EMBERVY_VOICE_MESSAGES: "1" });
  try {
    const page = await (await fetch(`${app.base}/`, { headers: { ...viaTunnel, cookie: app.cookie } })).text();
    expect(page).toContain('<meta name="embervy-voice" content="message">');

    const tap = await fetch(`${app.base}/api/voice`, { method: "POST", headers: { ...viaTunnel, cookie: app.cookie }, body: voiceForm(1000) });
    expect(tap.status).toBe(400);
    expect(app.inbox().length).toBe(0);
    expect(ears.seen.length).toBe(0);

    const sent = await fetch(`${app.base}/api/voice`, { method: "POST", headers: { ...viaTunnel, cookie: app.cookie }, body: voiceForm(4000) });
    expect(sent.status).toBe(200);
    const [msg] = await waitFor(() => app.inbox().length >= 1 ? app.inbox() : null);
    expect(msg.type).toBe("voice");
    expect(msg.text).toBe("[Voice message, heard]\n[tone: dry]\n*laughs* Yes, great.");
    expect(ears.seen[0].prompt).toBe("Names: Ada, Bo.");
    expect(ears.seen[0].keys).toEqual(["deadline_s", "path", "prompt"]);
    expect(ears.seen[0].existed).toBe(true);
    expect(ears.seen[0].path).toBe(msg.audio_path);
  } finally {
    await app.stop();
    ears.stop();
  }
}, 30_000);

test("dictation: the ears' plain words, no tone line; the temporary file is gone; no page mark without the switch", async () => {
  const ears = fakeEars(() => Response.json({ text: "Plain words.", woven: "[tone: dry]\nPlain words." }));
  const app = await startApp({ EMBERVY_HEAR_URL: ears.url });
  try {
    const page = await (await fetch(`${app.base}/`, { headers: { ...viaTunnel, cookie: app.cookie } })).text();
    expect(page).not.toContain("embervy-voice");

    const res = await fetch(`${app.base}/api/voice/transcribe`, { method: "POST", headers: { ...viaTunnel, cookie: app.cookie, "content-type": "audio/mp4" }, body: new Uint8Array(3000) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "Plain words." });
    expect(ears.seen[0].keys).toEqual(["deadline_s", "path"]);
    expect(ears.seen[0].path.endsWith(".m4a")).toBe(true);
    expect(app.images().filter((name) => name.startsWith("dictation-"))).toEqual([]);
  } finally {
    await app.stop();
    ears.stop();
  }
}, 30_000);

test("local service unavailable: the voice message stays unheard and only dictation uses the enabled fallback", async () => {
  const ears = fakeEars(() => new Response("busy", { status: 503 }));
  const worker = Bun.serve({ port: 0, fetch: () => Response.json({ text: "From the worker." }) });
  const app = await startApp({ EMBERVY_HEAR_URL: ears.url, EMBERVY_HEAR_FALLBACK: "on", EMBERVY_URL: `http://127.0.0.1:${worker.port}`, EMBERVY_API_KEY: "voice-key" });
  try {
    const sent = await fetch(`${app.base}/api/voice`, { method: "POST", headers: { ...viaTunnel, cookie: app.cookie }, body: voiceForm(4000) });
    expect(sent.status).toBe(200);
    const [msg] = await waitFor(() => app.inbox().length >= 1 ? app.inbox() : null);
    expect(msg.text).toBe("[Voice message, not heard: ask the person to repeat it or to write it.]");

    const res = await fetch(`${app.base}/api/voice/transcribe`, { method: "POST", headers: { ...viaTunnel, cookie: app.cookie, "content-type": "audio/webm" }, body: new Uint8Array(3000) });
    expect(await res.json()).toEqual({ text: "From the worker." });
  } finally {
    await app.stop();
    ears.stop();
    worker.stop(true);
  }
}, 30_000);

test("voice message confirms immediately before hearing finishes, stays visible in history, and deduplicates repeats", async () => {
  const ears = fakeEars(async () => {
    await Bun.sleep(800);
    return Response.json({ text: "Long message.", woven: "Long message." });
  });
  const app = await startApp({ EMBERVY_HEAR_URL: ears.url, EMBERVY_VOICE_MESSAGES: "1" });
  const post = (voiceId?: string) => {
    const form = voiceForm(4000);
    if (voiceId) form.append("voice_id", voiceId);
    return fetch(`${app.base}/api/voice`, { method: "POST", headers: { ...viaTunnel, cookie: app.cookie }, body: form }).then((r) => r.json() as Promise<any>);
  };
  try {
    const recording = "3f6b2a1c-9d4e-4f7a-8b2c-1e5d6a7b8c9d";
    const t0 = Date.now();
    const firstDone = await post(recording);
    const elapsed = Date.now() - t0;
    expect(firstDone.ok).toBe(true);
    // Confirmed immediately while the 800ms hearing step is still running
    expect(elapsed).toBeLessThan(650);
    expect(app.inbox().length).toBe(0);

    // Reloading messages while hearing is still running already shows the user's voice bubble
    const midHistory = await (await fetch(`${app.base}/api/messages`, { headers: { ...viaTunnel, cookie: app.cookie } })).json() as any[];
    expect(midHistory.some((m) => m.id === firstDone.id && m.type === "voice" && m.audio_url === firstDone.audio_url)).toBe(true);

    // Repeat while hearing is in progress returns repeat: true and does not trigger a second hear call
    const whileHearing = await post(recording);
    expect(whileHearing).toEqual({ ok: true, id: firstDone.id, audio_url: firstDone.audio_url, repeat: true });

    await waitFor(() => app.inbox().length >= 1 ? app.inbox() : null);
    const afterwards = await post(recording);
    expect(afterwards).toEqual({ ok: true, id: firstDone.id, audio_url: firstDone.audio_url, repeat: true });

    expect(app.inbox().length).toBe(1);
    expect(app.inbox()[0].voice_id).toBe(recording);
    expect(ears.seen.length).toBe(1);

    // After delivery, history contains the bubble exactly once (pending note cleared)
    const afterHistory = await (await fetch(`${app.base}/api/messages`, { headers: { ...viaTunnel, cookie: app.cookie } })).json() as any[];
    expect(afterHistory.filter((m) => m.id === firstDone.id)).toHaveLength(1);

    await post("7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f");
    await post();
    await post("bad id with spaces");
    await waitFor(() => app.inbox().length >= 4 ? app.inbox() : null);
    expect(app.inbox().length).toBe(4);
    expect(app.inbox()[3].voice_id).toBeUndefined();
  } finally {
    await app.stop();
    ears.stop();
  }
}, 30_000);

test("voice messages arrive in inbox in receipt order even when the second finishes hearing first", async () => {
  let call = 0;
  const ears = fakeEars(async () => {
    const n = ++call;
    if (n === 1) await Bun.sleep(500);
    return Response.json({ text: `Message ${n}`, woven: `Message ${n}` });
  });
  const app = await startApp({ EMBERVY_HEAR_URL: ears.url, EMBERVY_VOICE_MESSAGES: "1" });
  try {
    const r1 = await (await fetch(`${app.base}/api/voice`, { method: "POST", headers: { ...viaTunnel, cookie: app.cookie }, body: voiceForm(4000) })).json() as any;
    const r2 = await (await fetch(`${app.base}/api/voice`, { method: "POST", headers: { ...viaTunnel, cookie: app.cookie }, body: voiceForm(4000) })).json() as any;
    const msgs = await waitFor(() => app.inbox().length >= 2 ? app.inbox() : null);
    expect(msgs.map((m) => m.id)).toEqual([r1.id, r2.id]);
    expect(msgs[0].text).toContain("Message 1");
    expect(msgs[1].text).toContain("Message 2");
  } finally {
    await app.stop();
    ears.stop();
  }
}, 30_000);

test("pending confirmed voice recordings survive a restart and are delivered once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-pending-restart-"));
  const pendingDir = join(dir, "data", "voice-pending");
  mkdirSync(pendingDir, { recursive: true });
  writeFileSync(join(pendingDir, "pending-1.json"), JSON.stringify({
    id: "pending-1",
    ts: "2026-10-10T10:00:00.000Z",
    type: "voice",
    audio_url: "/api/images/pending-1.mp3",
    audio_path: join(dir, "data", "images", "pending-1.mp3"),
    duration: 7,
    transcript: "Device fallback words",
    voice_id: "11111111-2222-3333-4444-555555555555",
  }));

  const app = await startApp({ EMBERVY_VOICE_MESSAGES: "1" }, dir);
  try {
    const msgs = await waitFor(() => app.inbox().length >= 1 ? app.inbox() : null);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].id).toBe("pending-1");
    expect(msgs[0].text).toContain("[Voice message, delivered without hearing after a restart]");
    expect(msgs[0].text).toContain("Device fallback words");
    expect(readdirSync(pendingDir)).toEqual([]);
  } finally {
    await app.stop();
  }
}, 30_000);

test("the wait for the ears grows with the recording and is passed on as deadline_s", async () => {
  const ears = fakeEars(() => Response.json({ text: "Heard.", woven: "Heard." }));
  const send = async (base: string, cookie: string, duration: string) => {
    const form = new FormData();
    form.append("audio", new Blob([new Uint8Array(4000)], { type: "audio/webm" }), "voice.webm");
    form.append("duration", duration);
    return fetch(`${base}/api/voice`, { method: "POST", headers: { ...viaTunnel, cookie }, body: form });
  };
  const app = await startApp({ EMBERVY_HEAR_URL: ears.url, EMBERVY_VOICE_MESSAGES: "1" });
  try {
    expect((await send(app.base, app.cookie, "100")).status).toBe(200);
    expect((await send(app.base, app.cookie, "4")).status).toBe(200);
    expect((await send(app.base, app.cookie, "1000")).status).toBe(200);
    await waitFor(() => app.inbox().length >= 3 && ears.seen.length >= 3);
    // The app passes on what is left of the wait, so a busy machine reports a few milliseconds less.
    expect(ears.seen.map((s) => Math.ceil(s.deadline_s!))).toEqual([280, 45, 600]);
    for (const [i, full] of [280, 45, 600].entries()) expect(full - ears.seen[i].deadline_s!).toBeLessThan(1);
  } finally {
    await app.stop();
  }
  const capped = await startApp({ EMBERVY_HEAR_URL: ears.url, EMBERVY_VOICE_MESSAGES: "1", EMBERVY_HEAR_WAIT_MAX: "120", EMBERVY_HEAR_WAIT_PER_SECOND: "nonsense" });
  try {
    expect((await send(capped.base, capped.cookie, "40")).status).toBe(200);
    await waitFor(() => capped.inbox().length >= 1 && ears.seen.length >= 4);
    expect(Math.ceil(ears.seen.at(-1)!.deadline_s!)).toBe(120);
    expect(120 - ears.seen.at(-1)!.deadline_s!).toBeLessThan(1);
  } finally {
    await capped.stop();
    ears.stop();
  }
}, 30_000);

test("restart recovery ignores nested reply_to IDs, respects seq order, and rejects mismatched traversal IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-pending-hardening-"));
  const dataDir = join(dir, "data");
  const pendingDir = join(dataDir, "voice-pending");
  mkdirSync(pendingDir, { recursive: true });

  // Inbox already holds a reply referencing pending voice ID "voice-a" inside reply_to (must NOT suppress delivery!)
  writeFileSync(join(dataDir, "inbox.jsonl"), JSON.stringify({
    id: "later-msg",
    text: "Replying to pending voice",
    ts: "2026-10-10T10:00:05.000Z",
    reply_to: { id: "voice-a", snippet: "0:05", role: "user" },
  }) + "\n");

  // Canary file outside voice-pending that a crafted traversal record must NEVER unlink
  const canary = join(dataDir, "push-subscriptions.json");
  writeFileSync(canary, "[]");

  // Reverse alphabetical filenames ("zzz-first" has seq=1, "voice-a" has seq=2)
  writeFileSync(join(pendingDir, "zzz-first.json"), JSON.stringify({
    id: "zzz-first",
    seq: 1,
    ts: "2026-10-10T10:00:01.000Z",
    type: "voice",
    audio_url: "/api/images/zzz-first.mp3",
    audio_path: join(dataDir, "images", "zzz-first.mp3"),
    duration: 4,
  }));
  writeFileSync(join(pendingDir, "voice-a.json"), JSON.stringify({
    id: "voice-a",
    seq: 2,
    ts: "2026-10-10T10:00:02.000Z",
    type: "voice",
    audio_url: "/api/images/voice-a.mp3",
    audio_path: join(dataDir, "images", "voice-a.mp3"),
    duration: 5,
  }));
  // Malformed record whose id attempts path traversal and does not match its filename
  writeFileSync(join(pendingDir, "bad-record.json"), JSON.stringify({
    id: "../push-subscriptions",
    seq: 3,
    ts: "2026-10-10T10:00:03.000Z",
    type: "voice",
    audio_url: "/api/images/bad.mp3",
    audio_path: join(dataDir, "images", "bad.mp3"),
    duration: 3,
  }));

  const app = await startApp({ EMBERVY_VOICE_MESSAGES: "1" }, dir);
  try {
    const msgs = await waitFor(() => app.inbox().length >= 3 ? app.inbox() : null);
    expect(msgs.map((m) => m.id)).toEqual(["later-msg", "zzz-first", "voice-a"]);
    // Canary file untouched; only valid delivered pending records removed
    expect(existsSync(canary)).toBe(true);
    expect(readdirSync(pendingDir)).toEqual(["bad-record.json"]);
  } finally {
    await app.stop();
  }
}, 30_000);

test("restart recovery safely separates new JSONL record after a truncated partial line in inbox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-partial-line-"));
  const dataDir = join(dir, "data");
  const pendingDir = join(dataDir, "voice-pending");
  mkdirSync(pendingDir, { recursive: true });
  // Simulate a prior partial write without trailing newline (e.g. after ENOSPC)
  writeFileSync(join(dataDir, "inbox.jsonl"), '{"id":"broken');
  writeFileSync(join(pendingDir, "rec-ok.json"), JSON.stringify({
    id: "rec-ok",
    seq: 1,
    ts: "2026-10-10T10:00:01.000Z",
    type: "voice",
    audio_url: "/api/images/rec-ok.mp3",
    audio_path: join(dataDir, "images", "rec-ok.mp3"),
    duration: 4,
    heard_text: "[Voice message, heard]\nSaved words.",
  }));
  const app = await startApp({ EMBERVY_VOICE_MESSAGES: "1" }, dir);
  try {
    const raw = await waitFor(() => {
      const text = readFileSync(join(dataDir, "inbox.jsonl"), "utf8");
      return text.includes('"id":"rec-ok"') ? text : null;
    });
    const parsedLines = raw.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    expect(parsedLines).toHaveLength(1);
    expect(parsedLines[0].id).toBe("rec-ok");
    expect(parsedLines[0].text).toBe("[Voice message, heard]\nSaved words.");
  } finally {
    await app.stop();
  }
}, 30_000);

test("a restart while a recording is being heard loses no spoken word, and the order stays", async () => {
  let open = false;
  const ears = fakeEars(async (body) => {
    if (!open) await Bun.sleep(60_000);
    return Response.json({ ok: true, text: body.path.includes("second") ? "second words" : "spoken words" });
  });
  const env = { EMBERVY_VOICE_MESSAGES: "1", EMBERVY_HEAR_URL: ears.url };
  const first = await startApp(env);
  const posted = await fetch(`${first.base}/api/voice`, { method: "POST", headers: { cookie: first.cookie, ...viaTunnel }, body: voiceForm(4000) });
  expect(posted.status).toBe(200);
  const { id } = await posted.json() as { id: string };
  await waitFor(() => ears.seen.length);
  expect(first.inbox()).toEqual([]);
  await first.stop(true);
  // A second recording, confirmed later, that had already been heard when the app went down.
  const pending = join(first.dir, "data", "voice-pending");
  writeFileSync(join(pending, "second.json"), JSON.stringify({ id: "second", seq: Date.now() * 1000 + 9e9, ts: new Date().toISOString(), type: "voice", audio_url: "/api/images/second.mp3", audio_path: "/etc/passwd", duration: 2, heard_text: "second words" }));
  open = true;
  const again = await startApp(env, first.dir);
  try {
    const msgs = await waitFor(() => again.inbox().length >= 2 ? again.inbox() : null);
    expect(msgs.map((m) => m.id)).toEqual([id, "second"]);
    expect(msgs[0].text).toContain("spoken words");
    expect(msgs[0].text).not.toContain("without hearing");
    expect(readdirSync(pending)).toEqual([]);
  } finally { await again.stop(); ears.stop(); }
}, 40_000);

test("words typed right behind a voice message reach the agent behind it", async () => {
  const ears = fakeEars(async () => { await Bun.sleep(700); return Response.json({ ok: true, text: "spoken words" }); });
  const app = await startApp({ EMBERVY_VOICE_MESSAGES: "1", EMBERVY_HEAR_URL: ears.url });
  try {
    const headers = { cookie: app.cookie, ...viaTunnel };
    expect((await fetch(`${app.base}/api/voice`, { method: "POST", headers, body: voiceForm(4000) })).status).toBe(200);
    const text = await fetch(`${app.base}/api/message`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ text: "typed words" }) });
    expect(text.status).toBe(200);
    const msgs = app.inbox();
    expect(msgs).toHaveLength(2);
    expect(msgs[0].type).toBe("voice");
    expect(msgs[1].text).toBe("typed words");
  } finally { await app.stop(); ears.stop(); }
}, 30_000);

test("ears that come up after the app still hear what was left open, before anything newer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-late-ears-"));
  const pending = join(dir, "data", "voice-pending"), images = join(dir, "data", "images");
  mkdirSync(pending, { recursive: true }); mkdirSync(images, { recursive: true });
  writeFileSync(join(images, "open.webm"), "audio");
  writeFileSync(join(pending, "open.json"), JSON.stringify({ id: "open", seq: 1, ts: new Date().toISOString(), type: "voice", audio_url: "/api/images/open.webm", audio_path: join(images, "open.webm"), duration: 2 }));
  let up = false;
  const ears = fakeEars(async (body) => up ? Response.json({ ok: true, text: body.path.includes("open") ? "left open" : "newer" }) : new Response("", { status: 503 }));
  const app = await startApp({ EMBERVY_VOICE_MESSAGES: "1", EMBERVY_HEAR_URL: ears.url, EMBERVY_VOICE_EARS_WAIT_MS: "20000" }, dir);
  try {
    const headers = { cookie: app.cookie, ...viaTunnel };
    await waitFor(() => ears.seen.length >= 2);
    setTimeout(() => { up = true; }, 1500);
    await Bun.sleep(1600);
    expect((await fetch(`${app.base}/api/voice`, { method: "POST", headers, body: voiceForm(4000) })).status).toBe(200);
    const msgs = await waitFor(() => app.inbox().length >= 2 ? app.inbox() : null);
    expect(msgs.map((m) => m.id === "open" ? "open" : "new")).toEqual(["open", "new"]);
    expect(msgs[0].text).toContain("left open");
  } finally { await app.stop(); ears.stop(); }
}, 40_000);

test("while the ears hang, only the first typed message waits", async () => {
  const ears = fakeEars(async () => { await Bun.sleep(60_000); return Response.json({ ok: true, text: "late" }); });
  const app = await startApp({ EMBERVY_VOICE_MESSAGES: "1", EMBERVY_HEAR_URL: ears.url });
  try {
    const headers = { cookie: app.cookie, ...viaTunnel };
    await fetch(`${app.base}/api/voice`, { method: "POST", headers, body: voiceForm(4000) });
    const took: number[] = [];
    for (const text of ["one", "two", "three"]) {
      const at = Date.now();
      expect((await fetch(`${app.base}/api/message`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ text }) })).status).toBe(200);
      took.push(Date.now() - at);
    }
    expect(took[0]).toBeGreaterThan(7_000);
    expect(Math.max(took[1], took[2])).toBeLessThan(2_000);
    expect(app.inbox().map((m) => m.text)).toEqual(["one", "two", "three"]);
  } finally { await app.stop(); ears.stop(); }
}, 40_000);

test("while the inbox cannot be written, confirmed recordings wait in their order", async () => {
  const ears = fakeEars((body) => Response.json({ ok: true, text: body.path }));
  const app = await startApp({ EMBERVY_VOICE_MESSAGES: "1", EMBERVY_HEAR_URL: ears.url });
  try {
    const inbox = join(app.dir, "data", "inbox.jsonl");
    mkdirSync(inbox); // Every write fails, as on a full disk.
    const send = async () => (await (await fetch(`${app.base}/api/voice`, { method: "POST", headers: { cookie: app.cookie, ...viaTunnel }, body: voiceForm(4000) })).json() as any).id;
    const ids = [await send(), await send()];
    await Bun.sleep(19_500); // Longer than the first round of attempts.
    rmSync(inbox, { recursive: true });
    const msgs = await waitFor(() => app.inbox().length >= 2 ? app.inbox() : null);
    expect(msgs.map((m) => m.id)).toEqual(ids);
    expect(readdirSync(join(app.dir, "data", "voice-pending"))).toEqual([]);
  } finally { await app.stop(); ears.stop(); }
}, 60_000);

test("an entry cut off before its line end does not swallow the next one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-line-end-"));
  const pending = join(dir, "data", "voice-pending");
  mkdirSync(pending, { recursive: true });
  const entry = { id: "whole", type: "voice", text: "spoken", ts: new Date().toISOString(), audio_url: "/api/images/whole.webm" };
  writeFileSync(join(dir, "data", "inbox.jsonl"), JSON.stringify(entry));
  writeFileSync(join(pending, "whole.json"), JSON.stringify({ ...entry, audio_path: "whole.webm", duration: 1, heard_text: "spoken" }));
  const app = await startApp({}, dir);
  try {
    // The recording counts as delivered only once its line is closed, for the agent reads whole lines.
    await waitFor(() => !readdirSync(pending).length);
    expect(readFileSync(join(dir, "data", "inbox.jsonl"), "utf8")).toEndWith("}\n");
    const headers = { cookie: app.cookie, ...viaTunnel, "content-type": "application/json" };
    expect((await fetch(`${app.base}/api/message`, { method: "POST", headers, body: JSON.stringify({ text: "typed" }) })).status).toBe(200);
    expect(app.inbox().map((m) => m.text)).toEqual(["spoken", "typed"]);
  } finally { await app.stop(); }
}, 30_000);

test("a damaged record is rebuilt from its recording, and a conversion that hangs holds nobody up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-damaged-"));
  const pending = join(dir, "data", "voice-pending"), images = join(dir, "data", "images"), bin = join(dir, "bin");
  for (const path of [pending, images, bin]) mkdirSync(path, { recursive: true });
  writeFileSync(join(pending, "cut.json"), '{"id":"cut","ty');
  writeFileSync(join(images, "cut.webm"), "audio");
  writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const ears = fakeEars((body) => Response.json({ ok: true, text: body.path.includes("cut") ? "old words" : "new words" }));
  const app = await startApp({ EMBERVY_VOICE_MESSAGES: "1", EMBERVY_HEAR_URL: ears.url, EMBERVY_VOICE_CONVERT_MS: "300", PATH: `${bin}:${process.env.PATH}` }, dir);
  try {
    const posted = await fetch(`${app.base}/api/voice`, { method: "POST", headers: { cookie: app.cookie, ...viaTunnel }, body: voiceForm(4000) });
    expect(posted.status).toBe(200);
    expect((await posted.json() as any).audio_url).toEndWith(".webm");
    const msgs = await waitFor(() => app.inbox().length >= 2 ? app.inbox() : null);
    expect(msgs[0]).toMatchObject({ id: "cut", audio_url: "/api/images/cut.webm" });
    expect(msgs[0].text).toContain("old words");
    expect(msgs[1].text).toContain("new words");
  } finally { await app.stop(); ears.stop(); }
}, 30_000);
