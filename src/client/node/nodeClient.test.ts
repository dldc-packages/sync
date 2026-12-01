import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  expectCommitEventOrder,
  expectCommonClientSurface,
  recordCommitEvents,
} from "../../../tests/commonClientContract.ts";
import { startTestServer, type TestServer } from "../../../tests/nodeTestServer.ts";
import {
  decodeDerived,
  decodeState,
  derive,
  reducer,
  sanitizeAction,
  sanitizeContext,
  restoreAction,
  restoreContext,
  type Action,
  type Context,
} from "../../../tests/nodeTestData.ts";
import { waitFor } from "../../../tests/waitFor.ts";
import { assertOk } from "../common/errors.ts";
import { createNodeClient, type TNodeClientParams } from "./nodeClient.ts";

let root: string;
let directory: string;
let server: TestServer;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dldc-sync-node-client-"));
  directory = join(root, "client");
  server = await startTestServer(join(root, "server"));
});

afterEach(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function createClient(
  overrides: Partial<TNodeClientParams<Action, Context>> = {},
): ReturnType<typeof createNodeClient<Action, Context>> {
  return createNodeClient<Action, Context>({
    directory,
    stateFileName: "state.json",
    metaFileName: "meta.json",
    derivedFileName: "derived.json",
    syncPath: (clientId) => `${server.url}/api/client/${clientId}/sync`,
    dispatchPath: (clientId) => `${server.url}/api/client/${clientId}/dispatch`,
    getContext: async (signal) => {
      const response = await fetch(`${server.url}/me`, { signal });
      assertOk(response);
      return (await response.json()) as Context;
    },
    getContextTimeoutMs: 1_000,
    getReducer: () => Promise.resolve(reducer),
    getDerive: () => Promise.resolve(derive),
    sanitizeAction,
    restoreAction,
    sanitizeContext,
    restoreContext,
    maxStoredErrors: 20,
    reconnectBaseDelay: 20,
    reconnectMaxDelay: 40,
    ...overrides,
  });
}

describe("createNodeClient (in-process, shared CommonClient contract)", () => {
  it("exposes the full environment-agnostic surface and throws before ready", async () => {
    const client = createClient();
    expectCommonClientSurface(client);
    expect(() => client.getState()).toThrow("Client not ready");
    expect(() => client.getDerived()).toThrow("Client not ready");
    expect(() => client.getContext()).toThrow("Client not ready");
    expect(() => client.getDebugState()).toThrow("Client not ready");
    expect(() => client.getStateVersion()).toThrow("Client not ready");

    await client.ready();
    expect(client.getContext()).toEqual({ userId: "u1" });
    expect(client.getStateVersion()).toBeGreaterThanOrEqual(1);
    client.stop();
  });

  it("delivers dispatched BEFORE derived BEFORE state, with getState already committed", async () => {
    const client = createClient();
    await client.ready();

    const events: string[] = [];
    recordCommitEvents(client, events);

    await client.dispatchAsync({ kind: "add", id: "a" }, 42);

    const index = events.findIndex((event) => event.startsWith("dispatched:42:"));
    expect(index).toBeGreaterThanOrEqual(0);
    expectCommitEventOrder(events.slice(index, index + 3), 42);
    expect(decodeState(client.getState()).items).toEqual([{ id: "a" }]);
    expect(decodeDerived(client.getDerived()).count).toBe(1);
    client.stop();
  });

  it("dispatchAsync rejects before ready and sends nothing", async () => {
    const client = createClient();
    await expect(client.dispatchAsync({ kind: "add", id: "early" })).rejects.toThrow(
      "Cannot dispatch before client.ready()",
    );
    const ready = client.ready();
    client.stop();
    await expect(ready).rejects.toThrow("Client stopped");
  });

  it("stop() rejects a pending dispatch instead of hanging", async () => {
    const client = createClient();
    await client.ready();

    const pending = client.dispatchAsync({ kind: "add", id: "pending" }, 7);
    client.stop();
    await expect(pending).rejects.toThrow("Client stopped");
  });

  it("dispatchAsync rejects when the dispatch fails to apply", async () => {
    const client = createClient({
      restoreAction: (data) => {
        const action = data as Action;
        if (action.id === "boom") throw new Error("cannot restore action");
        return action;
      },
    });
    await client.ready();

    await expect(client.dispatchAsync({ kind: "add", id: "boom" }, 5)).rejects.toThrow(
      "Dispatch failed to apply",
    );
    client.stop();
  });

  it("rejects ready() when startup has no context", async () => {
    const client = createClient({ getContext: async () => null });
    await expect(client.ready()).rejects.toThrow(
      "Client failed to initialize: No context available",
    );
    client.stop();
  });

  it("rejects ready() when the session expires during startup", async () => {
    server.setMode("unauthorized");
    let expired = 0;
    const client = createClient({ onSessionExpired: () => (expired += 1) });

    await expect(client.ready()).rejects.toThrow("Session expired before the client became ready");
    expect(expired).toBe(1);
    // The failure is sticky, never a hang.
    await expect(client.ready()).rejects.toThrow("Session expired");
  });

  it("rejects dispatches thrown at the dispatch queue after the session expires", async () => {
    let expired = false;
    const client = createClient({
      onSessionExpired: () => {
        expired = true;
      },
    });
    await client.ready();

    server.setMode("unauthorized");
    server.dropSyncStreams();
    await waitFor(() => expired, "session expiry callback");

    await expect(client.dispatchAsync({ kind: "add", id: "late" })).rejects.toThrow();
  });
});
