import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import worker from "./src/index";

// POST /dream's bearer check compares in constant time. No network: the model
// call is answered by a stub, the RAG binding is a fake.

const TOKEN = "dream-test-token-0123456789";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  setSystemTime();
});

const env = (extra: Record<string, unknown> = {}) => ({
  RAG: { fetch: async () => new Response("{}", { status: 503 }) },
  OPENROUTER_API_KEY: "not-a-key",
  ...extra,
});
const dream = (auth: string | null, e: Record<string, unknown>) =>
  worker.fetch(new Request("https://dream.example/dream", {
    method: "POST",
    headers: auth === null ? {} : { Authorization: auth },
  }), e as any);

describe("dream-worker bearer door", () => {
  test("missing, prefix, longer and wrong tokens get 401 unauthorized", async () => {
    for (const auth of [null, "", `Bearer ${TOKEN.slice(0, -1)}`, `Bearer ${TOKEN}x`, "Bearer wrong", TOKEN]) {
      const res = await dream(auth, env({ DREAM_AUTH_TOKEN: TOKEN }));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
  });

  test("no DREAM_AUTH_TOKEN configured: 503, as before", async () => {
    expect((await dream(`Bearer ${TOKEN}`, env())).status).toBe(503);
  });

  test("manual and due scheduled runs skip archive and model requests without a usable key", async () => {
    setSystemTime(new Date("2026-05-04T04:00:00Z"));
    const calls: string[] = [];
    globalThis.fetch = (async () => {
      calls.push("model");
      return new Response(null, { status: 401 });
    }) as typeof fetch;
    for (const key of [undefined, "", " \t "]) {
      const config = env({
        DREAM_AUTH_TOKEN: TOKEN, DREAM_HOUR: "4", DREAM_TIMEZONE: "UTC", OPENROUTER_API_KEY: key,
        RAG: { fetch: async () => { calls.push("archive"); return Response.json({ results: [] }); } },
        DB: { prepare() { calls.push("database"); throw new Error("Unexpected database access"); } },
      });
      const res = await dream(`Bearer ${TOKEN}`, config);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "skipped", error: "OPENROUTER_API_KEY missing" });
      const pending: Promise<unknown>[] = [];
      await worker.scheduled({} as any, config as any, {
        waitUntil(task: Promise<unknown>) { pending.push(task); },
      } as any);
      await Promise.all(pending);
      expect(calls).toEqual([]);
    }
  });

  test("the model key is checked again after the archive search", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return new Response(null, { status: 401 });
    }) as typeof fetch;
    const config = env({
      DREAM_AUTH_TOKEN: TOKEN,
      RAG: { fetch: async () => {
        config.OPENROUTER_API_KEY = " ";
        return Response.json({ results: [] });
      } },
    });
    const res = await dream(`Bearer ${TOKEN}`, config);
    expect(config.OPENROUTER_API_KEY).toBe(" ");
    expect(res.status).toBe(503);
    expect(requests).toBe(0);
  });

  test("the right token passes the door", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response("stubbed", { status: 500 });
    }) as typeof fetch;
    const res = await dream(`Bearer ${TOKEN}`, env({ DREAM_AUTH_TOKEN: TOKEN }));
    expect(res.status).toBe(502); // past the gate, stopped by the stubbed model call
    expect(calls).toHaveLength(1);
  });
});
