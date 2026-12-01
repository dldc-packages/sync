import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTestServer, type TestServer } from "../../../tests/nodeTestServer.ts";
import {
  decodeDerived,
  decodeState,
  derive,
  encode,
  reducer,
  sanitizeAction,
  sanitizeContext,
  restoreAction,
  restoreContext,
  type Action,
  type Context,
} from "../../../tests/nodeTestData.ts";
import { waitFor } from "../../../tests/waitFor.ts";
import type { Bookkeeping } from "../common/storage.ts";
import { assertOk } from "../common/errors.ts";
import { createNodeClient, type NodeClient, type TNodeClientParams } from "./nodeClient.ts";

let root: string;
let directory: string;
let server: TestServer;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dldc-sync-node-e2e-"));
  directory = join(root, "client");
  server = await startTestServer(join(root, "server"));
});

afterEach(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function createClient(
  overrides: Partial<TNodeClientParams<Action, Context>> = {},
): NodeClient<Action, Context> {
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
    reconnectBaseDelay: 25,
    reconnectMaxDelay: 50,
    ...overrides,
  });
}

function seedServer(ids: string[]): void {
  server.store.update(() => encode({ items: ids.map((id) => ({ id })) }), {
    clientId: null,
    clientLastApplied: null,
  });
}

function serverIds(): string[] {
  return decodeState(server.store.getCurrent()).items.map((item) => item.id);
}

function clientIds(client: NodeClient<Action, Context>): string[] {
  return decodeState(client.getState()).items.map((item) => item.id);
}

function metaPath(): string {
  return join(directory, "meta.json");
}

function stopClient(client: NodeClient<Action, Context>): Promise<void> {
  client.stop();
  // Give aborted loops a turn to release the directory before the next client.
  return new Promise((resolve) => setTimeout(resolve, 50));
}

describe("NodeClient HTTP e2e", () => {
  it("syncs the initial server content and applies an optimistic dispatchAsync", async () => {
    seedServer(["seed"]);
    const client = createClient();
    await client.ready();

    expect(client.getContext()).toEqual({ userId: "u1" });
    // ready() delivers the persisted snapshot; the initial server patch lands
    // right after it (same as the browser client).
    await waitFor(() => clientIds(client).includes("seed"), "initial server content");
    expect(clientIds(client)).toEqual(["seed"]);
    expect(decodeDerived(client.getDerived()).ids).toEqual(["seed"]);

    const snapshots: string[][] = [];
    client.subscribeState((bytes) => {
      snapshots.push(decodeState(bytes).items.map((item) => item.id));
    });

    await client.dispatchAsync({ kind: "add", id: "local" }, 1);

    // dispatchAsync resolved only after the commit snapshot reached the state
    // subscribers (the action is already in the last delivered snapshot).
    expect(snapshots.at(-1)).toEqual(["seed", "local"]);
    expect(clientIds(client)).toEqual(["seed", "local"]);
    expect(decodeDerived(client.getDerived()).count).toBe(2);

    await waitFor(() => serverIds().includes("local"), "server to apply the local action");
    await waitFor(() => client.getDebugState().outboxCount === 0, "client outbox to drain");
    expect(clientIds(client)).toEqual(["seed", "local"]);

    await stopClient(client);
  });

  it("restarts offline from persisted state/context, keeps a queued dispatch and flushes it", async () => {
    seedServer(["seed"]);
    const first = createClient();
    await first.ready();
    await waitFor(() => clientIds(first).includes("seed"), "first client initial content");
    expect(clientIds(first)).toEqual(["seed"]);
    await stopClient(first);

    // The network is down: getContext fails and startup falls back to the
    // saved context; the sync/send loops retry in the background.
    server.setMode("fail");
    const offline = createClient();
    await offline.ready();
    expect(offline.getContext()).toEqual({ userId: "u1" });
    expect(clientIds(offline)).toEqual(["seed"]);
    expect(decodeDerived(offline.getDerived()).ids).toEqual(["seed"]);

    await offline.dispatchAsync({ kind: "add", id: "offline" }, 2);
    expect(clientIds(offline)).toEqual(["seed", "offline"]);
    expect(decodeDerived(offline.getDerived()).ids).toEqual(["seed", "offline"]);

    // The offline action is persisted in the outbox (and the context too), so
    // it survives a full process-style restart while still offline.
    const persisted = JSON.parse(await readFile(metaPath(), "utf8")) as Bookkeeping;
    expect(persisted.outbox.map((entry) => (entry.action._action as Action).id)).toEqual([
      "offline",
    ]);
    expect(persisted.context).not.toBeNull();

    await stopClient(offline);

    const restarted = createClient();
    await restarted.ready();
    expect(restarted.getContext()).toEqual({ userId: "u1" });
    expect(clientIds(restarted)).toEqual(["seed", "offline"]);
    expect(decodeDerived(restarted.getDerived()).ids).toEqual(["seed", "offline"]);

    // The server comes back: the persisted outbox flushes on its own.
    server.setMode("ok");
    await waitFor(() => serverIds().includes("offline"), "offline action to reach the server");
    await waitFor(
      () => restarted.getDebugState().outboxCount === 0,
      "restarted client outbox to drain",
    );
    expect(clientIds(restarted)).toEqual(["seed", "offline"]);

    await stopClient(restarted);
  });

  it("refresh() reconnects and applies a fresh server state (not just local)", async () => {
    seedServer(["a"]);
    // A long reconnect delay proves refresh() itself reconnects: without it the
    // background loop would not retry for a minute.
    const client = createClient({ reconnectBaseDelay: 60_000, reconnectMaxDelay: 60_000 });
    await client.ready();
    await waitFor(() => clientIds(client).includes("a"), "initial content before refresh");
    expect(clientIds(client)).toEqual(["a"]);

    server.dropSyncStreams();
    await new Promise((resolve) => setTimeout(resolve, 50));

    seedServer(["a", "b"]);
    expect(serverIds()).toEqual(["a", "b"]);
    // The stream is closed and the client is sleeping on its long backoff, so
    // no background patch can have updated it.
    expect(clientIds(client)).toEqual(["a"]);

    client.refresh();
    await waitFor(() => clientIds(client).includes("b"), "refresh to fetch the new server state");
    expect(clientIds(client)).toEqual(["a", "b"]);
    expect(decodeDerived(client.getDerived()).ids).toEqual(["a", "b"]);

    await stopClient(client);
  });

  it("forceRefresh() clears the outbox and errors, then refetches the server state", async () => {
    seedServer(["a"]);
    const client = createClient();
    await client.ready();
    await waitFor(() => clientIds(client).includes("a"), "initial content before forceRefresh");

    server.setMode("fail");
    server.dropSyncStreams();
    await client.dispatchAsync({ kind: "add", id: "offline" }, 3);
    expect(clientIds(client)).toEqual(["a", "offline"]);

    // Inject a stored error into the persisted bookkeeping.
    const meta = JSON.parse(await readFile(metaPath(), "utf8")) as Bookkeeping;
    meta.errors.push({
      id: "injected",
      ts: new Date().toISOString(),
      kind: "Send",
      message: "injected error",
      stack: "injected",
      count: 1,
    });
    await writeFile(metaPath(), JSON.stringify(meta), "utf8");

    client.forceRefresh();
    await waitFor(
      () => client.getDebugState().outboxCount === 0 && client.getDebugState().errors.length === 0,
      "forceRefresh to clear outbox and errors",
    );

    const cleared = JSON.parse(await readFile(metaPath(), "utf8")) as Bookkeeping;
    expect(cleared.outbox).toEqual([]);
    expect(cleared.errors).toEqual([]);

    server.setMode("ok");
    await waitFor(
      () => clientIds(client).includes("a"),
      "forceRefresh to refetch the server state",
    );
    expect(clientIds(client)).toEqual(["a"]);
    expect(decodeDerived(client.getDerived()).ids).toEqual(["a"]);

    await stopClient(client);
  });
});
