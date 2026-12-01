import type { TSubscriptionCallback, TUnsubscribe } from "@dldc/pubsub";
import type { TDebugState } from "./storage.ts";

/**
 * The environment-agnostic client surface shared by every transport.
 *
 * `BrowserClient` implements it on top of a browser worker (and adds `receive`);
 * an in-process client can implement the same interface with injected
 * storage and locking. Read/subscription semantics are identical everywhere:
 *
 * - `ready()` resolves once the first snapshot is delivered; it rejects if the
 *   client fails to start and keeps rejecting afterwards.
 * - Getters throw before `ready()` and return the latest snapshot afterwards.
 * - `dispatchAsync(action, id)` resolves only after the local commit snapshot
 *   (the one containing the action) has been delivered.
 * - `subscribeDispatched(id)` fires with `getState()` already at the commit
 *   snapshot, but BEFORE `subscribeState` is notified of it.
 */
export interface CommonClient<Action, Context> {
  /**
   * Resolves once the client is initialized and the first snapshot is
   * delivered. Rejects if the client fails to start (e.g. no context, an
   * expired session during startup, or a startup error) instead of hanging.
   * Once failed, it keeps rejecting.
   */
  ready(): Promise<void>;
  subscribeState(callback: TSubscriptionCallback<Uint8Array>): TUnsubscribe;
  /**
   * Fires with the derived value (index/cache) for the same snapshot that
   * `subscribeState` delivers, immediately before it. One event per
   * snapshot. When the browser engine runs with `emitDerived: false`, only the
   * initial (Ready) derived is delivered — later snapshots don't fire it.
   */
  subscribeDerived(callback: TSubscriptionCallback<Uint8Array>): TUnsubscribe;
  /**
   * Fires with the id of a dispatch at the exact moment its commit snapshot
   * (the one that contains the action) is ready but not yet delivered.
   *
   * Ordering: by the time this callback runs, `getState()` already returns
   * the commit snapshot, and the callback runs synchronously BEFORE that
   * snapshot reaches `subscribeState` subscribers. So an app with a
   * main-thread optimistic layer can drop its overlay for that action here and
   * the next render reconciles to the authoritative snapshot — no re-apply, no
   * flicker.
   *
   * The id is the one passed to `dispatchAsync(action, id)`.
   */
  subscribeDispatched(callback: TSubscriptionCallback<number>): TUnsubscribe;
  subscribeDebugState(callback: TSubscriptionCallback<TDebugState>): TUnsubscribe;
  getState(): Uint8Array;
  getStateVersion(): number;
  getDerived(): Uint8Array;
  getContext(): Context;
  getDebugState(): TDebugState;
  dispatch(action: Action): void;
  dispatchAsync(action: Action, id?: number): Promise<void>;
  clearError(id: string): void;
  clearAllErrors(): void;
  refresh(): void;
  forceRefresh(): void;
  /**
   * Recompute the derived value from the committed server content, ignoring
   * the current one — `derive` is re-run with an empty previous value so it
   * fully rebuilds instead of diffing incrementally.
   *
   * Use it after a `derive` schema/format change or when the persisted derived
   * has drifted. Fire-and-forget like `refresh`: when the recomputed value is
   * ready, a new state + derived snapshot is delivered, so `subscribeDerived`
   * fires and `getDerived()` returns the fresh value.
   */
  forceRecomputeDerived(): void;
  stop(): void;
}
