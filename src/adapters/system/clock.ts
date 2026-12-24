import type { ClockPort } from "../../ports/clock.js";

export const systemClock: ClockPort = {
  now: () => new Date(),
};
