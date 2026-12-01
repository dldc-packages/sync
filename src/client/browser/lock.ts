import type { Lock } from "../common/store.ts";

/**
 * Browser lock implementation backed by `navigator.locks`.
 *
 * The engine core receives a `Lock` through its parameters instead of importing
 * this module, so it can run in environments without Web Locks.
 */
export const withLock: Lock = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
  return await navigator.locks.request(name, { mode: "exclusive" }, fn);
};
