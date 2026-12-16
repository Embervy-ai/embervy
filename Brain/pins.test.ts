import { expect, test } from "bun:test";
import { parsePinTtl, PinTtlError } from "./pins";

const now = new Date("2026-01-01");
const zone = "Europe/Berlin";

test("absolute pin times use the offset in effect before each clock change", () => {
  expect(parsePinTtl("2026-03-29 01:30", now, zone).toISOString()).toBe("2026-03-29T00:30:00.000Z");
  expect(parsePinTtl("2026-10-25 01:30", now, zone).toISOString()).toBe("2026-10-24T23:30:00.000Z");
});

test("absolute pin times reject the skipped hour", () => {
  expect(() => parsePinTtl("2026-03-29 02:30", now, zone)).toThrow(PinTtlError);
});

test("absolute pin times reject invalid calendar dates and clock values", () => {
  for (const value of [
    "0000-01-01 10:00", "2026-13-01 10:00", "2026-01-00 10:00", "2026-02-31 10:00",
    "2100-02-29 10:00", "2026-01-01 24:00", "2026-01-01 12:60",
  ]) {
    expect(() => parsePinTtl(value, now, zone)).toThrow(PinTtlError);
  }
});

test("absolute pin times accept ordinary dates and leap days", () => {
  expect(parsePinTtl("2026-07-15 10:00", now, zone).toISOString()).toBe("2026-07-15T08:00:00.000Z");
  expect(parsePinTtl("2000-02-29 00:00", now, zone).toISOString()).toBe("2000-02-28T23:00:00.000Z");
  expect(parsePinTtl("0096-02-29 23:59", now, "UTC").toISOString()).toBe("0096-02-29T23:59:00.000Z");
});

test("relative pin times use the next local midnight or elapsed hours", () => {
  expect(parsePinTtl("end_of_day", now, zone).toISOString()).toBe("2026-01-01T23:00:00.000Z");
  expect(parsePinTtl("2h", now, zone).toISOString()).toBe("2026-01-01T02:00:00.000Z");
});
