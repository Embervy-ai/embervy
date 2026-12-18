// Loaded only in the integration test child. Keep provider traffic on loopback.
const realFetch = globalThis.fetch;
const port = Number(process.env.TEST_GEMINI_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid test provider port");
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === "https://generativelanguage.googleapis.com") {
    return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
  }
  if (url.hostname !== "127.0.0.1") throw new Error("Unexpected external request in voice test");
  return realFetch(input, init);
}) as typeof fetch;
