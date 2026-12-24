/** Time source. Injected everywhere so domain logic and tests stay deterministic (design: domain has no clock). */
export interface ClockPort {
  now(): Date;
}
