// T-010: clock and ID ports with their system and fake implementations.
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/adapters/fakes/clock.js";
import { SequentialIds } from "../../src/adapters/fakes/id.js";
import { systemClock } from "../../src/adapters/system/clock.js";
import { uuidIds } from "../../src/adapters/system/id.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("FakeClock", () => {
  it("starts at a fixed instant and only moves when advanced", () => {
    const clock = new FakeClock("2027-01-02T10:00:00.000Z");
    expect(clock.now().toISOString()).toBe("2027-01-02T10:00:00.000Z");
    expect(clock.now().toISOString()).toBe("2027-01-02T10:00:00.000Z");
    clock.advance(1500);
    expect(clock.now().toISOString()).toBe("2027-01-02T10:00:01.500Z");
  });

  it("returns a copy, so callers cannot move time", () => {
    const clock = new FakeClock();
    clock.now().setFullYear(1999);
    expect(clock.now().getUTCFullYear()).toBe(2027);
  });

  it("refuses to move backwards", () => {
    expect(() => new FakeClock().advance(-1)).toThrow(RangeError);
  });
});

describe("SequentialIds", () => {
  it("produces deterministic lower-case UUID-shaped IDs", () => {
    const ids = new SequentialIds();
    const first = ids.newId();
    const second = ids.newId();
    expect(first).toBe("00000000-0000-4000-8000-000000000001");
    expect(second).toBe("00000000-0000-4000-8000-000000000002");
    expect(first).toMatch(uuidPattern);
  });
});

describe("system adapters", () => {
  it("systemClock returns the current time", () => {
    const before = Date.now();
    const now = systemClock.now().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
  });

  it("uuidIds returns distinct lower-case UUIDs", () => {
    const a = uuidIds.newId();
    const b = uuidIds.newId();
    expect(a).toMatch(uuidPattern);
    expect(b).toMatch(uuidPattern);
    expect(a).not.toBe(b);
  });
});
