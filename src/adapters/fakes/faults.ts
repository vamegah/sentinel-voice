// Fault injection for fakes (T-019). Each fake takes a FaultPlan; the next call of an operation consumes
// the next planned fault for that operation. Without a plan, fakes behave correctly.
import { ExternalFailureError, ExternalTimeoutError } from "../../errors/index.js";

export type Fault = "timeout" | "error";

export class FaultPlan {
  private readonly queues = new Map<string, Fault[]>();

  /** Plans faults for the next calls of an operation, in order. */
  plan(operation: string, ...faults: Fault[]): this {
    this.queues.set(operation, [...(this.queues.get(operation) ?? []), ...faults]);
    return this;
  }

  /** Throws the next planned fault for the operation, if any. */
  apply(operation: string, dependency: string): void {
    const fault = this.queues.get(operation)?.shift();
    if (fault === "timeout") throw new ExternalTimeoutError(dependency, 1000);
    if (fault === "error") throw new ExternalFailureError(dependency);
  }

  pending(operation: string): number {
    return this.queues.get(operation)?.length ?? 0;
  }
}
