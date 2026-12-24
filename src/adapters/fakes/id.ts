import type { IdPort } from "../../ports/id.js";

/** Deterministic IDs for tests: valid lower-case UUID shape with a running counter in the last group. */
export class SequentialIds implements IdPort {
  private counter = 0;

  constructor(private readonly prefix = "00000000-0000-4000-8000") {}

  newId(): string {
    this.counter += 1;
    return `${this.prefix}-${this.counter.toString(16).padStart(12, "0")}`;
  }
}
