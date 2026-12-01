import type { Lock } from "../common/store.ts";

/**
 * In-process `Lock` for the Node client.
 *
 * The browser uses `navigator.locks` to serialize storage transactions across
 * tabs. A Node process has no such global lock and the supported model is one
 * `NodeClient` per directory per process, so a promise-chain mutex per lock
 * name is enough: it serializes the store transactions and the send loop
 * within this process.
 *
 * A rejected task must not poison the chain: the next caller still runs once
 * the previous task settles (failure or success).
 */
export function createNodeLock(): Lock {
  const tails = new Map<string, Promise<void>>();

  return <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const previous = tails.get(name) ?? Promise.resolve();
    const result = previous.then(fn);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    tails.set(name, tail);
    void tail.then(() => {
      // Drop the entry once this task is the last one, so a long-lived process
      // does not retain a promise per lock name forever.
      if (tails.get(name) === tail) {
        tails.delete(name);
      }
    });
    return result;
  };
}
