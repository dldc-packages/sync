import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserClient, createWorkerClient } from "./browserClient.ts";
import type { CommonClient } from "../common/commonClient.ts";
import type { TWorkerInMessage } from "./messages.ts";

type TestAction = { type: "noop" };
type TestContext = { userId: string };

function createClient() {
  const emit = vi.fn<(message: TWorkerInMessage) => void>();
  const client = createBrowserClient<TestAction, TestContext>({
    emit,
    sanitizeAction: (action) => action,
    restoreContext: (data) => data as TestContext,
  });
  return { client, emit };
}

const readyMessage = {
  kind: "Ready",
  context: { _context: { userId: "u1" } },
  state: new Uint8Array([1, 2, 3]).buffer,
  derived: new Uint8Array(0).buffer,
} as const;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createBrowserClient.ready", () => {
  it("rejects when the worker reports InitFailed", async () => {
    const { client } = createClient();
    const readyPromise = client.ready();
    client.receive({ kind: "InitFailed", error: "No context available" });
    await expect(readyPromise).rejects.toThrow("Worker failed to initialize: No context available");
    // ready() must keep rejecting, never resolve.
    await expect(client.ready()).rejects.toThrow("Worker failed to initialize");
  });

  it("rejects when SessionExpired arrives before Ready", async () => {
    vi.stubGlobal("location", { pathname: "/", replace: vi.fn() });
    const { client } = createClient();
    const readyPromise = client.ready();
    client.receive({ kind: "SessionExpired" });
    await expect(readyPromise).rejects.toThrow("Session expired before the worker became ready");
    await expect(client.ready()).rejects.toThrow("Session expired");
  });

  it("rejects after stop()", async () => {
    const { client } = createClient();
    const readyPromise = client.ready();
    client.stop();
    await expect(readyPromise).rejects.toThrow("Worker stopped");
    await expect(client.ready()).rejects.toThrow("Worker stopped");
  });

  it("still rejects if a failure races a Ready message", async () => {
    const { client } = createClient();
    const readyPromise = client.ready();
    client.receive({ kind: "InitFailed", error: "boom" });
    client.receive(readyMessage);
    await expect(readyPromise).rejects.toThrow("Worker failed to initialize");
    // The failure is sticky even after the racing Ready updated the snapshot.
    await expect(client.ready()).rejects.toThrow("Worker failed to initialize");
    expect(client.getState()).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("rejects when the worker stops while a dispatch is pending", async () => {
    const { client } = createClient();
    client.receive(readyMessage);
    const pending = client.dispatchAsync({ type: "noop" }, 9);
    client.stop();
    await expect(pending).rejects.toThrow("Worker stopped");
  });
});

describe("createBrowserClient messages", () => {
  it("resolves ready() and delivers state on Ready", async () => {
    const { client } = createClient();
    const readyPromise = client.ready();
    client.receive(readyMessage);
    await expect(readyPromise).resolves.toBeUndefined();
    expect(client.getState()).toEqual(new Uint8Array([1, 2, 3]));
    expect(client.getContext()).toEqual({ userId: "u1" });
    expect(client.getStateVersion()).toBe(1);
  });

  it("throws from getters before Ready", () => {
    const { client } = createClient();
    expect(() => client.getState()).toThrow("Worker not ready");
    expect(() => client.getDerived()).toThrow("Worker not ready");
    expect(() => client.getContext()).toThrow("Worker not ready");
    expect(() => client.getDebugState()).toThrow("Worker not ready");
    expect(() => client.getStateVersion()).toThrow("Worker not ready");
  });

  it("updates debug state on DebugState", async () => {
    const { client } = createClient();
    client.receive(readyMessage);
    const states: number[] = [];
    client.subscribeDebugState((debug) => states.push(debug.outboxCount));
    client.receive({ kind: "DebugState", outboxCount: 3, errors: [] });
    expect(states).toEqual([3]);
    expect(client.getDebugState()).toEqual({ outboxCount: 3, errors: [] });
  });
});

describe("CommonClient contract (fake in-memory transport)", () => {
  it("exposes the full environment-agnostic surface", () => {
    const { client } = createClient();
    const common: CommonClient<TestAction, TestContext> = client;
    for (const method of [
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
    ] as const) {
      expect(typeof common[method]).toBe("function");
    }
  });

  it("delivers the commit snapshot with dispatched BEFORE derived BEFORE state", async () => {
    const { client } = createClient();
    const events: string[] = [];
    client.subscribeDispatched((id) => {
      events.push(`dispatched:${id}:${client.getState()[0]}`);
    });
    client.subscribeDerived((bytes) => events.push(`derived:${bytes[0]}`));
    client.subscribeState((bytes) => events.push(`state:${bytes[0]}`));

    client.receive(readyMessage);
    events.length = 0;

    client.receive({
      kind: "State",
      content: new Uint8Array([9, 9]).buffer,
      derived: new Uint8Array([7]).buffer,
      dispatchedId: 42,
    });

    expect(events).toEqual(["dispatched:42:9", "derived:7", "state:9"]);
    expect(client.getState()).toEqual(new Uint8Array([9, 9]));
    expect(client.getDerived()).toEqual(new Uint8Array([7]));
    expect(client.getStateVersion()).toBe(2);
  });

  it("keeps the previous derived when a snapshot omits it", async () => {
    const { client } = createClient();
    const derivedEvents: number[] = [];
    client.subscribeDerived((bytes) => derivedEvents.push(bytes[0] ?? -1));
    client.receive({
      kind: "Ready",
      context: { _context: { userId: "u1" } },
      state: new Uint8Array([1]).buffer,
      derived: new Uint8Array([5]).buffer,
    });
    derivedEvents.length = 0;

    client.receive({ kind: "State", content: new Uint8Array([2]).buffer });

    expect(derivedEvents).toEqual([]);
    expect(client.getDerived()).toEqual(new Uint8Array([5]));
  });

  it("dispatch sends a sanitized fire-and-forget message", () => {
    const { client, emit } = createClient();
    client.receive(readyMessage);
    client.dispatch({ type: "noop" });
    expect(emit).toHaveBeenCalledWith({
      kind: "Dispatch",
      action: { _action: { type: "noop" } },
    });
  });

  it("dispatchAsync resolves only after the commit snapshot was delivered", async () => {
    const { client, emit } = createClient();
    client.receive(readyMessage);

    let resolved = false;
    const pending = client.dispatchAsync({ type: "noop" }, 7).then(() => {
      resolved = true;
    });

    expect(emit).toHaveBeenCalledWith({
      kind: "Dispatch",
      id: 7,
      ack: true,
      action: { _action: { type: "noop" } },
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    client.receive({
      kind: "State",
      content: new Uint8Array([8]).buffer,
      dispatchedId: 7,
    });
    await pending;
    expect(resolved).toBe(true);
    expect(client.getState()).toEqual(new Uint8Array([8]));
  });

  it("dispatchAsync rejects when the worker reports a failed dispatch", async () => {
    const { client } = createClient();
    client.receive(readyMessage);
    const pending = client.dispatchAsync({ type: "noop" }, 3);
    client.receive({ kind: "Dispatched", id: 3, ok: false });
    await expect(pending).rejects.toThrow("Dispatch failed to apply");
  });

  it("dispatchAsync rejects before ready and sends nothing", async () => {
    const { client, emit } = createClient();
    await expect(client.dispatchAsync({ type: "noop" })).rejects.toThrow(
      "Cannot dispatch before client.ready()",
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it("control methods post the expected protocol messages", () => {
    const { client, emit } = createClient();
    client.clearError("err-1");
    client.clearAllErrors();
    client.refresh();
    client.forceRefresh();
    client.forceRecomputeDerived();
    expect(emit.mock.calls.map(([message]) => message)).toEqual([
      { kind: "ClearError", id: "err-1" },
      { kind: "ClearAllErrors" },
      { kind: "Refresh" },
      { kind: "ForceRefresh" },
      { kind: "ForceRecomputeDerived" },
    ]);
  });
});

describe("deprecated aliases", () => {
  it("createWorkerClient is the same function as createBrowserClient", () => {
    expect(createWorkerClient).toBe(createBrowserClient);
  });

  it("createWorkerClient keeps working with the same behavior", async () => {
    const emit = vi.fn<(message: TWorkerInMessage) => void>();
    const client = createWorkerClient<TestAction, TestContext>({
      emit,
      sanitizeAction: (action) => action,
      restoreContext: (data) => data as TestContext,
    });
    client.receive(readyMessage);
    expect(client.getContext()).toEqual({ userId: "u1" });
    client.dispatch({ type: "noop" });
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
