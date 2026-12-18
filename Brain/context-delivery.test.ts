import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// State paths are bound at import time. Give each test an isolated module and ledger.
function withReminder(check: string, withInlet = false) {
  const dir = mkdtempSync(join(tmpdir(), "context-delivery-"));
  try {
    const system = join(dir, "system.md");
    writeFileSync(system, "You are a test assistant.");
    const script = `
      import assert from "node:assert/strict";
      import { buildContextBlock, prepareContextBlock, makeInitialState, runTurn, PINS_FILE, PROJECTION } from ${JSON.stringify(join(import.meta.dir, "brain.ts"))};
      import { appendDueReminders, readPendingReminders } from ${JSON.stringify(join(import.meta.dir, "sense.ts"))};
      import { addPin, initialPinsState, savePinsState } from ${JSON.stringify(join(import.meta.dir, "pins.ts"))};
      const state = makeInitialState([]);
      const file = process.env.BRAIN_REMINDERS_PENDING;
      const now = new Date();
      appendDueReminders(file, [{ id: 42, due_at: now.toISOString(), content: "PROBE" }], now);
      const reminder = () => readPendingReminders(file)[0];
      ${check}
    `;
    const worker = join(dir, "inlet.ts");
    if (withInlet) writeFileSync(worker, 'console.log("context for " + process.argv[2]);');
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      cwd: dir, env: {
        ...(withInlet ? { PATH: process.env.PATH!, BRAIN_INLET_WORKER: worker } : {}),
        HOME: dir, BRAIN_NO_ENV_FILE: "1", BRAIN_STERILE: "1", BRAIN_SYSTEM: system,
        BRAIN_STATE_DIR: dir, BRAIN_LOG_DIR: dir, BRAIN_REMINDERS_PENDING: join(dir, "pending.jsonl"),
        BRAIN_HEAD: "claude", BRAIN_SENSE: "on", BRAIN_LIVE_VIEW: "off",
      },
    });
    expect({ status: result.exitCode, stderr: result.stderr.toString() }).toEqual({ status: 0, stderr: "" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("repeated context previews keep a due reminder pending", () => {
  withReminder(`
    const first = await buildContextBlock(state, "test", false);
    assert.match(first, /PROBE/);
    assert.equal(reminder().delivered, false);
    const second = await buildContextBlock(state, "test", false);
    assert.match(second, /PROBE/);
    assert.equal(reminder().delivered, false);
  `);
});

test("only a committed context consumes reminders, pins and the pending drift marker", () => {
  withReminder(`
    savePinsState(PINS_FILE, addPin(initialPinsState(), "PIN-CHECK", "1h", now).state);
    const marker = { marker: "drift", ordered: "requested", served: "actual" };
    state.pendingDriftMarker = marker;
    state.flagInletBlock = "previous";
    const prepared = await prepareContextBlock(state, "test", false);
    assert.match(prepared.block, /PROBE/);
    assert.match(prepared.block, /PIN-CHECK/);
    assert.equal(reminder().delivered, false);
    assert.equal(state.senseState, null);
    assert.equal(state.pendingDriftMarker, marker);
    assert.equal(state.pinsShownSig, undefined);
    assert.equal(state.flagInletBlock, "previous");
    prepared.commit();
    assert.equal(reminder().delivered, true);
    assert.equal(reminder().delivered_via, "sense");
    assert.ok(state.senseState);
    assert.equal(state.pendingDriftMarker, null);
    assert.ok(state.pinsShownSig);
    assert.equal(state.flagInletBlock, undefined);
    const next = await prepareContextBlock(state, "test", false);
    assert.doesNotMatch(next.block, /PROBE|PIN-CHECK/);
  `);
});

test("skipped, unavailable and failed API turns preserve the reminder until a response arrives", () => {
  withReminder(`
    state.wakeLoaded = true;
    state.head = { name: "api", transport: "api", model: "fixture", contextWindow: 100000,
      endpoint: "https://fixture.invalid/model", unavailable: null };
    let requests = 0;
    let failFirst = true;
    globalThis.fetch = async (url, options) => {
      requests++;
      assert.equal(url, state.head.endpoint);
      assert.match(options.body, /PROBE/);
      assert.equal(reminder().delivered, false);
      if (failFirst) {
        failFirst = false;
        return new Response("upstream unavailable", { status: 500 });
      }
      return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: "Done" } }] });
    };
    const beginTurn = PROJECTION.drift.beginTurn;
    PROJECTION.drift.beginTurn = state => ({ state, recycle: null, modelCall: false, hint: "skipped" });
    assert.equal(await runTurn(state, "test", false), "skipped");
    assert.equal(reminder().delivered, false);
    PROJECTION.drift.beginTurn = beginTurn;
    state.head.unavailable = "offline";
    await assert.rejects(runTurn(state, "test", false), /offline/);
    assert.equal(requests, 0);
    assert.equal(reminder().delivered, false);
    state.head.unavailable = null;
    await assert.rejects(runTurn(state, "first-try", false), /500/);
    assert.equal(requests, 1);
    assert.equal(reminder().delivered, false);
    await runTurn(state, "retry", false);
    assert.equal(requests, 2);
    assert.equal(reminder().delivered, true);
  `);
});

test("a pipe failure before the write preserves context; a failure after the write does not", () => {
  withReminder(`
    state.wakeLoaded = true;
    let accept = false;
    state.pipe = {
      isAlive: () => true, canSteer: () => false,
      async send(payload, options) {
        assert.match(payload, /PROBE/);
        assert.equal(reminder().delivered, false);
        if (accept) options.onWritten();
        throw new Error("fixture failure");
      },
    };
    await assert.rejects(runTurn(state, "test", false), /fixture failure/);
    assert.equal(reminder().delivered, false);
    assert.equal(state.senseState, null);
    accept = true;
    await assert.rejects(runTurn(state, "retry", false), /fixture failure/);
    assert.equal(reminder().delivered, true);
    assert.ok(state.senseState);
  `);
});

test("a failed API turn rolls back unacknowledged context blocks so retry sends reminders once", () => {
  withReminder(`
    const bodies = [];
    let fail = true;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push(await req.text());
        if (fail) { fail = false; return new Response("boom", { status: 500 }); }
        return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
      },
    });
    try {
      state.head = { name: "api", transport: "api", endpoint: "http://127.0.0.1:" + server.port + "/v1", apiKey: "k", model: "m", contextWindow: 100000, pipeEnv: {}, unavailable: null };
      state.wakeLoaded = true;
      await assert.rejects(runTurn(state, "first", false));
      assert.equal(reminder().delivered, false);
      await runTurn(state, "retry", false);
      assert.equal(reminder().delivered, true);
      assert.equal(bodies.length, 2);
      assert.equal((bodies[1].match(/PROBE/g) || []).length, 1);
    } finally {
      server.stop(true);
    }
  `);
});

test("a steer delivers its own inlet without replacing the turn inlet", () => {
  withReminder(`
    state.flagInletBlock = "previous";
    const steer = await prepareContextBlock(state, "steer", true, false);
    assert.match(steer.block, /context for steer/);
    steer.commit();
    assert.equal(state.flagInletBlock, "previous");
    const fresh = await prepareContextBlock(state, "fresh", true, true);
    fresh.commit();
    assert.match(state.flagInletBlock, /context for fresh/);
    (await prepareContextBlock(state, "empty", false, true)).commit();
    assert.equal(state.flagInletBlock, undefined);
  `, true);
});

test("prepareContextBlock without clearFlagInlet preserves previous flagInletBlock when inlet is empty", () => {
  withReminder(`
    state.flagInletBlock = "<inlet>kept</inlet>";
    const steer = await prepareContextBlock(state, "mid-turn", false, false);
    steer.commit();
    assert.equal(state.flagInletBlock, "<inlet>kept</inlet>");
    const fresh = await prepareContextBlock(state, "new-turn", false);
    fresh.commit();
    assert.equal(state.flagInletBlock, undefined);
  `);
});
