import { describe, expect, test } from "bun:test";
import { apiLiveTurnSnapshot } from "./brain";

describe("API-head live turn usage", () => {
  test("publishes the live window and uncached work of one completed hop", () => {
    const snapshot = apiLiveTurnSnapshot(
      { main: 0, helpers: 0, startedAt: 1000, estimated: true },
      { prompt_tokens: 120000, completion_tokens: 2500, prompt_tokens_details: { cached_tokens: 90000 } }, 1, 1, 2000,
    );
    expect(snapshot).toMatchObject({ main: 2500, helpers: 0, startedAt: 1000, estimated: false, cold: 32500, window: 122500, lastEventAt: 2000 });
  });
  test("accumulates hops while the window follows the latest hop", () => {
    const first = apiLiveTurnSnapshot(null, { prompt_tokens: 100000, completion_tokens: 1000 }, 1, 1, 1000);
    const second = apiLiveTurnSnapshot(first, { prompt_tokens: 104000, completion_tokens: 700 }, 1, 1, 2000);
    expect(second).toMatchObject({ main: 1700, cold: 205700, window: 104700, estimated: false });
  });
  test("marks fallback estimates honestly", () => {
    expect(apiLiveTurnSnapshot(null, undefined, 80000, 600, 3000)).toMatchObject({ main: 600, cold: 80600, window: 80600, estimated: true });
  });
});
