import { describe, expect, it } from "vitest";
import { createClientState } from "./clientState.ts";

type TestContext = { userId: string };

const readySnapshot = {
  content: new Uint8Array([1, 2, 3]),
  derived: new Uint8Array([4]),
  context: { userId: "u1" },
};

describe("createClientState snapshots", () => {
  it("throws from getters before the first snapshot and exposes it after", () => {
    const state = createClientState<TestContext>();
    expect(() => state.getState()).toThrow("Client not ready");
    expect(() => state.getStateVersion()).toThrow("Client not ready");
    expect(() => state.getDerived()).toThrow("Client not ready");
    expect(() => state.getContext()).toThrow("Client not ready");
    expect(() => state.getDebugState()).toThrow("Client not ready");

    state.commitReady(readySnapshot);

    expect(state.getState()).toEqual(new Uint8Array([1, 2, 3]));
    expect(state.getStateVersion()).toBe(1);
    expect(state.getDerived()).toEqual(new Uint8Array([4]));
    expect(state.getContext()).toEqual({ userId: "u1" });
    expect(state.getDebugState()).toEqual({ outboxCount: 0, errors: [] });
  });

  it("copies the snapshot buffers so later mutation cannot corrupt the state", () => {
    const state = createClientState<TestContext>();
    const content = new Uint8Array([1, 2, 3]);
    const derived = new Uint8Array([4]);
    state.commitReady({ content, derived, context: { userId: "u1" } });

    content[0] = 99;
    derived[0] = 99;
    expect(state.getState()).toEqual(new Uint8Array([1, 2, 3]));
    expect(state.getDerived()).toEqual(new Uint8Array([4]));
  });

  it("increments the state version on each later snapshot", () => {
    const state = createClientState<TestContext>();
    state.commitReady(readySnapshot);
    state.commitState({ content: new Uint8Array([5]) });
    state.commitState({ content: new Uint8Array([6]) });
    expect(state.getStateVersion()).toBe(3);
  });

  it("keeps the previous derived when a snapshot omits it", () => {
    const state = createClientState<TestContext>();
    const derivedEvents: number[] = [];
    state.subscribeDerived((bytes) => derivedEvents.push(bytes[0] ?? -1));
    state.commitReady(readySnapshot);
    derivedEvents.length = 0;

    state.commitState({ content: new Uint8Array([5]) });

    expect(state.getDerived()).toEqual(new Uint8Array([4]));
    expect(derivedEvents).toEqual([]);
  });

  it("emits dispatched BEFORE derived BEFORE state, with getState already updated", () => {
    const state = createClientState<TestContext>();
    state.commitReady(readySnapshot);
    const events: string[] = [];
    state.subscribeDispatched((id) => events.push(`dispatched:${id}:${state.getState()[0]}`));
    state.subscribeDerived((bytes) => events.push(`derived:${bytes[0]}`));
    state.subscribeState((bytes) => events.push(`state:${bytes[0]}`));

    state.commitState({
      content: new Uint8Array([9]),
      derived: new Uint8Array([7]),
      dispatchedId: 42,
    });

    expect(events).toEqual(["dispatched:42:9", "derived:7", "state:9"]);
  });
});

describe("createClientState ready", () => {
  it("resolves once and stays resolved", async () => {
    const state = createClientState<TestContext>();
    const readyPromise = state.ready();
    expect(state.isReady()).toBe(false);
    state.commitReady(readySnapshot);
    await expect(readyPromise).resolves.toBeUndefined();
    await expect(state.ready()).resolves.toBeUndefined();
    expect(state.isReady()).toBe(true);
  });

  it("rejects on failure and keeps rejecting on every call", async () => {
    const state = createClientState<TestContext>();
    const readyPromise = state.ready();
    state.failReady(new Error("boom"));
    await expect(readyPromise).rejects.toThrow("boom");
    await expect(state.ready()).rejects.toThrow("boom");
    await expect(state.ready()).rejects.toThrow("boom");
    expect(state.isReady()).toBe(false);
  });

  it("stays rejected when a Ready snapshot races a failure", async () => {
    const state = createClientState<TestContext>();
    const readyPromise = state.ready();
    state.failReady(new Error("boom"));
    state.commitReady(readySnapshot);
    await expect(readyPromise).rejects.toThrow("boom");
    await expect(state.ready()).rejects.toThrow("boom");
    // The racing snapshot still populated the getters.
    expect(state.getState()).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("does not fail a ready() that already resolved", async () => {
    const state = createClientState<TestContext>();
    state.commitReady(readySnapshot);
    await expect(state.ready()).resolves.toBeUndefined();
    state.failReady(new Error("late failure"));
    await expect(state.ready()).resolves.toBeUndefined();
  });
});

describe("createClientState dispatchAsync bookkeeping", () => {
  it("rejects beginDispatch before ready", () => {
    const state = createClientState<TestContext>();
    expect(() => state.beginDispatch()).toThrow("Cannot dispatch before client.ready()");
  });

  it("resolves a pending dispatch only after the commit snapshot is delivered", async () => {
    const state = createClientState<TestContext>();
    state.commitReady(readySnapshot);
    const events: string[] = [];
    state.subscribeState(() => events.push("state"));
    const pending = state.beginDispatch(7);

    let resolved = false;
    void pending.promise.then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);

    state.commitState({ content: new Uint8Array([8]), dispatchedId: 7 });
    await pending.promise;

    expect(resolved).toBe(true);
    expect(events).toEqual(["state"]);
    expect(state.getState()).toEqual(new Uint8Array([8]));
  });

  it("does not resolve a dispatch for a snapshot without its id", async () => {
    const state = createClientState<TestContext>();
    state.commitReady(readySnapshot);
    const pending = state.beginDispatch(7);
    let resolved = false;
    void pending.promise.then(() => {
      resolved = true;
    });

    state.commitState({ content: new Uint8Array([8]) });
    await Promise.resolve();
    expect(resolved).toBe(false);

    state.settleDispatch(7, true);
    await pending.promise;
    expect(resolved).toBe(true);
  });

  it("rejects a pending dispatch on a failed transport ack", async () => {
    const state = createClientState<TestContext>();
    state.commitReady(readySnapshot);
    const pending = state.beginDispatch(3);
    state.settleDispatch(3, false);
    await expect(pending.promise).rejects.toThrow("Dispatch failed to apply");
  });

  it("rejects every pending dispatch with the same reason", async () => {
    const state = createClientState<TestContext>();
    state.commitReady(readySnapshot);
    const one = state.beginDispatch(1);
    const two = state.beginDispatch(2);
    state.failPendingDispatches(new Error("stopped"));
    await expect(one.promise).rejects.toThrow("stopped");
    await expect(two.promise).rejects.toThrow("stopped");
  });
});
