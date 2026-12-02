import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { cleanRoomLabel, cleanRoomName } from "./room-names";
import { roomConfigFromEnv, roomEntries, roomStateFileName } from "./room-door";

test("room name source contains only printable ASCII, tabs and newlines", () => {
  const source = readFileSync(new URL("./room-names.ts", import.meta.url), "utf8");
  expect(source.match(/[^\u0009\u000a\u0020-\u007e]/g)).toBeNull();
});

test("label removal matches the baseline plus the additional BMP exclusions exhaustively", () => {
  // Frozen baseline class, spelled with escapes rather than invisible source characters.
  const baseline = /[\/<>\[\]\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u2028\u2029\u200b\u2060\ufeff]/g;
  const additional = /[\ud800-\udfff\u3164\u115f\u1160\uffa0\u206a-\u206f]/g;
  const mismatches: string[] = [];
  for (let cp = 0; cp <= 0xffff; cp++) {
    const input = `A${String.fromCharCode(cp)}B`;
    if (cleanRoomLabel(input) !== input.replace(baseline, "").replace(additional, "")) mismatches.push(cp.toString(16));
  }
  expect(mismatches).toEqual([]);
});

test("labels count code points, retain pairs, and remove lone surrogates and invisible names", () => {
  expect(cleanRoomLabel("\u{1f642}".repeat(41))).toBe("\u{1f642}".repeat(40));
  expect(cleanRoomLabel("A".repeat(39) + "\u{1f642}Z")).toBe("A".repeat(39) + "\u{1f642}");
  for (const cp of [0xd800, 0xdbff, 0xdc00, 0xdfff, 0x3164, 0x115f, 0x1160, 0xffa0,
    ...Array.from({ length: 6 }, (_, i) => 0x206a + i),
    ...Array.from({ length: 128 }, (_, i) => 0xe0000 + i)]) {
    const character = String.fromCodePoint(cp);
    expect(cleanRoomLabel(character)).toBe("?");
    expect(cleanRoomLabel(`A${character}B`)).toBe("AB");
  }
  expect(cleanRoomLabel("\ud800A\udc00")).toBe("A");
});

test("joiners preserve names and emoji while labels without visible characters fall back", () => {
  for (const name of ["می\u200cروم", "क्\u200dष", "👩\u200d💻", "A\u200cB", "A\u200dB", "A\u2063B"]) {
    expect(cleanRoomLabel(name)).toBe(name);
  }
  for (const name of ["\u2063", "\u200c\u200d", "\u0301\ufe0f", " \u2063 ", "\u2061"]) {
    expect(cleanRoomLabel(name)).toBe("?");
    expect(cleanRoomLabel(name, 40, "fallback")).toBe("fallback");
  }
  for (const name of ["!", "7", "字", "🙂", "$"]) expect(cleanRoomLabel(name)).toBe(name);
  expect(cleanRoomLabel("\u2063A", 1)).toBe("?");
});

test("ordinary labels and configured names retain their separate contracts", () => {
  for (const name of ["Member", "Élodie", "North-West", "中文 房间", "A_B"]) {
    expect(cleanRoomLabel(` ${name} `)).toBe(name);
    expect(cleanRoomName(` ${name} `)).toBe(name);
  }
  for (const value of [undefined, null, 42, "", " /[]<>\n"]) {
    expect(cleanRoomLabel(value)).toBe("?");
    expect(cleanRoomName(value)).toBe("Room");
  }
  expect(cleanRoomLabel("", 40, "")).toBe("");
  expect(cleanRoomLabel("abcdef", 3)).toBe("abc");
  expect(cleanRoomName("a.!/b")).toBe("ab");
  expect(cleanRoomName("a".repeat(41))).toBe("a".repeat(40));
  // Configured names deliberately retain the existing UTF-16 boundary.
  expect(cleanRoomName("\u{10400}".repeat(21))).toBe("\u{10400}".repeat(20));
  expect(cleanRoomName("a".repeat(39) + "\u{10400}")).toBe("a".repeat(39) + "\ud801");
});

test("configured names preserve the original single cleaning step at each boundary", () => {
  const raw = "a".repeat(39) + "\u{10400}";
  const cfg = roomConfigFromEnv({ EMBERVY_ROOM_URL: "https://room.example", EMBERVY_ROOM_TOKEN: "k".repeat(64), EMBERVY_ROOM_NAME: raw })!;
  expect(cfg.name).toBe("a".repeat(39) + "\ud801");
  expect(roomStateFileName(raw, 1)).toBe(`room-state-${cfg.name}.json`);
  const state = { after: new Date(0).toISOString(), seen: [] };
  const entries = roomEntries([{ id: "one", sender: "member", text: "message", ts: state.after }], state, raw).entries;
  expect(entries[0].room).toBe(raw);
  expect(entries[0].text).toBe(`[${cfg.name}/Member] message`);
});
