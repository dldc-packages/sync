import { expect } from "vitest";
import type { CommonClient } from "../src/client/common/commonClient.ts";

const COMMON_CLIENT_METHODS = [
  "ready",
  "subscribeState",
  "subscribeDerived",
  "subscribeDispatched",
  "subscribeDebugState",
  "getState",
  "getStateVersion",
  "getDerived",
  "getContext",
  "getDebugState",
  "dispatch",
  "dispatchAsync",
  "clearError",
  "clearAllErrors",
  "refresh",
  "forceRefresh",
  "forceRecomputeDerived",
  "stop",
] as const;

/** Every transport must expose the whole environment-agnostic client surface. */
export function expectCommonClientSurface<Action, Context>(
  client: CommonClient<Action, Context>,
): void {
  for (const method of COMMON_CLIENT_METHODS) {
    expect(typeof client[method]).toBe("function");
  }
}

/**
 * Record the commit sequence of one dispatch. The labels encode the observable
 * ordering guarantees: dispatched (with the state read *during* the callback),
 * then derived, then state.
 */
export function recordCommitEvents<Action, Context>(
  client: CommonClient<Action, Context>,
  events: string[],
): void {
  client.subscribeDispatched((id) => {
    events.push(`dispatched:${id}:${client.getState()[0]}`);
  });
  client.subscribeDerived((bytes) => {
    events.push(`derived:${bytes[0]}`);
  });
  client.subscribeState((bytes) => {
    events.push(`state:${bytes[0]}`);
  });
}

/**
 * Assert the CommonClient dispatch ordering contract for a single commit:
 * dispatched BEFORE derived BEFORE state, the dispatched id is the requested
 * one, and `getState()` inside `subscribeDispatched` already returned the
 * commit snapshot (same leading byte as the state event that follows).
 */
export function expectCommitEventOrder(events: string[], id: number): void {
  expect(events.map((event) => event.split(":")[0])).toEqual(["dispatched", "derived", "state"]);
  const dispatched = events[0].split(":");
  const state = events[2].split(":");
  expect(dispatched[1]).toBe(String(id));
  expect(dispatched[2]).toBe(state[1]);
}
