// Per-call serial execution (T-031). The TAC SDK fires the setup callback without awaiting it and queues
// prompts on its own, so a prompt can arrive while the setup event is still being handled. Running every
// event of one call in order on this instance avoids needless session version conflicts. Calls do not wait
// for each other. Across instances, the session store's version check still guards against conflicting writes.
export class CallQueue {
  private readonly tails = new Map<string, Promise<void>>();

  /** Runs the task after every earlier task for the same key. The returned promise settles with the task. */
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  /** Number of calls with queued or running work. */
  get size(): number {
    return this.tails.size;
  }
}
