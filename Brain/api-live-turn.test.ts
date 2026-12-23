import { describe, expect, test } from "bun:test";
import { apiLiveTurnSnapshot, openTurnLastEventTs, watchdogStateRecord } from "./brain";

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

  test("publishes last_event_ts only while an API turn is explicitly open (ignores stale pipe snapshots)", () => {
    const started = Date.UTC(2026, 11, 18, 10, 0, 0);
    const live = { main: 0, helpers: 0, startedAt: started, estimated: true, lastEventAt: started };
    const ts = openTurnLastEventTs("api", false, true, live);
    expect(ts).toBe("2026-12-18T10:00:00.000Z");

    const record = watchdogStateRecord({
      now: new Date(started), tokens: 30000, warn: 200000, cut: 220000, window: 1000000,
      sessionFile: "conversation-test.jsonl", lastWarnTs: "", lastCutTs: "", pid: 1,
      head: "gpt", model: "gpt-6.3-astra", turn: live, tool: null, last_event_ts: ts,
    });
    expect(record.last_event_ts).toBe("2026-12-18T10:00:00.000Z");
    expect(record.turn_started_at).toBe("2026-12-18T10:00:00.000Z");

    // Stale liveTurn leftover after pipe->api head switch must not show thinking while idle
    expect(openTurnLastEventTs("api", false, false, live)).toBeUndefined();
    expect(openTurnLastEventTs("api", false, true, null)).toBeUndefined();
    expect(openTurnLastEventTs("pipe", false, true, live)).toBeUndefined();
    expect(openTurnLastEventTs("pipe", true, false, live)).toBe("2026-12-18T10:00:00.000Z");
  });
});
