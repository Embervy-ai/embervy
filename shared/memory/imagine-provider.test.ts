import { afterEach, describe, expect, test } from "bun:test";
import worker, { imageProviderOrder } from "./src/index";

// Which image services imagine may send a prompt and a reference image to.
// A named provider is binding; "auto" tries the configured services in order.
// No network: every request is answered by a stub that records its address.

const ALL = { XAI_API_KEY: "xai-k", BFL_API_KEY: "bfl-k", OPENROUTER_API_KEY: "or-k" };
const KEY = "memory-test-key-0123456789";
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function recordFailures(): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    calls.push(String(input instanceof Request ? input.url : input));
    return new Response("upstream down", { status: 500 });
  }) as typeof fetch;
  return calls;
}

async function imagine(env: Record<string, unknown>, args: Record<string, unknown>): Promise<any> {
  const res = await worker.fetch(new Request("https://memory.example/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "imagine", arguments: args } }),
  }), { EMBERVY_API_KEY: KEY, ...env } as any);
  expect(res.status).toBe(200);
  return res.json();
}

const hosts = (calls: string[]) => calls.map((u) => new URL(u).hostname);

describe("imageProviderOrder", () => {
  test("explicit flux with all three keys set: only flux", () => {
    expect(imageProviderOrder("flux", ALL)).toEqual(["flux"]);
  });

  test("explicit grok with all three keys set: only grok", () => {
    expect(imageProviderOrder("grok", ALL)).toEqual(["grok"]);
  });

  test("auto: grok, flux, OpenRouter, each only when its key is set", () => {
    expect(imageProviderOrder("auto", ALL)).toEqual(["grok", "flux", "openrouter"]);
    expect(imageProviderOrder("auto", { BFL_API_KEY: "b", OPENROUTER_API_KEY: "o" })).toEqual(["flux", "openrouter"]);
    expect(imageProviderOrder("auto", { XAI_API_KEY: "x", OPENROUTER_API_KEY: "o" })).toEqual(["grok", "openrouter"]);
    expect(imageProviderOrder("auto", { OPENROUTER_API_KEY: "o" })).toEqual(["openrouter"]);
  });

  test("no provider given means auto", () => {
    for (const arg of [undefined, null, "", "  "]) expect(imageProviderOrder(arg, ALL)).toEqual(["grok", "flux", "openrouter"]);
  });

  test("explicit provider without its key: an error, even when the other keys are set", () => {
    expect(() => imageProviderOrder("grok", { BFL_API_KEY: "b", OPENROUTER_API_KEY: "o" })).toThrow("XAI_API_KEY is not configured");
    expect(() => imageProviderOrder("flux", { XAI_API_KEY: "x", OPENROUTER_API_KEY: "o" })).toThrow("BFL_API_KEY is not configured");
  });

  test("auto without any key, or an unknown name: an error", () => {
    expect(() => imageProviderOrder("auto", {})).toThrow("no image service is set up");
    expect(() => imageProviderOrder("openrouter", ALL)).toThrow('unknown provider "openrouter"');
  });
});

describe("imagine keeps a named provider's prompt with that provider", () => {
  test("flux fails: the error names flux and its failure; xAI and OpenRouter are never asked", async () => {
    const calls = recordFailures();
    const reply = await imagine(ALL, { prompt: "a quiet harbour", provider: "flux", reference_image_b64: "AAAA" });
    expect(reply.error.message).toContain("provider flux failed");
    expect(reply.error.message).toContain("Flux: HTTP 500");
    expect(hosts(calls)).toEqual(["api.bfl.ai"]);
  });

  test("grok fails: the error names grok; BFL and OpenRouter are never asked", async () => {
    const calls = recordFailures();
    const reply = await imagine(ALL, { prompt: "a quiet harbour", provider: "grok", reference_image_b64: "AAAA" });
    expect(reply.error.message).toContain("provider grok failed");
    expect(reply.error.message).toContain("Grok:");
    expect(hosts(calls)).toEqual(["api.x.ai"]);
  });

  test("named provider without its key: refused before any request, the reference URL included", async () => {
    const calls = recordFailures();
    const reply = await imagine({ XAI_API_KEY: "x", OPENROUTER_API_KEY: "o" }, { prompt: "p", provider: "flux", reference_image_url: "https://images.example/ref.jpg" });
    expect(reply.error.message).toContain("BFL_API_KEY is not configured");
    expect(calls).toEqual([]);
  });

  test("auto: tries the configured services in order and reports every failure", async () => {
    const calls = recordFailures();
    const reply = await imagine(ALL, { prompt: "p" });
    expect(reply.error.message).toContain("imagine: no image");
    expect(hosts(calls)).toEqual(["api.x.ai", "api.bfl.ai", "openrouter.ai"]);
  });
});
