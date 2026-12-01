import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createStore } from "../src/server.ts";
import type { TStore } from "../src/server/store.ts";
import type { Context } from "./nodeTestData.ts";
import { derive, reducer, restoreAction } from "./nodeTestData.ts";

export type TestServerMode = "ok" | "fail" | "unauthorized";

export interface TestServer {
  /** Base URL, e.g. `http://127.0.0.1:12345`. */
  url: string;
  store: TStore<Context>;
  /** `fail` answers every request (and `/me`) with 503 and drops streams. */
  setMode(mode: TestServerMode): void;
  /** Close every open sync stream; the client will reconnect with backoff. */
  dropSyncStreams(): void;
  close(): Promise<void>;
}

interface ActiveStream {
  controller: AbortController;
  response: ServerResponse;
}

/**
 * A real HTTP server around the library's `createStore`, with a mode switch
 * acting as the network: `fail` returns 503 for every request and closes open
 * sync streams, so tests can simulate the server being unreachable without
 * binding/unbinding ports.
 */
export async function startTestServer(dataDirectory: string): Promise<TestServer> {
  await mkdir(dataDirectory, { recursive: true });
  const store = await createStore({
    metaFilePath: join(dataDirectory, "state.sqlite"),
    stateFilePath: join(dataDirectory, "data.json"),
    derivedFilePath: join(dataDirectory, "data.derived"),
    restoreAction,
    getReducer: () => Promise.resolve(reducer),
    getDerive: () => Promise.resolve(derive),
  });

  let mode: TestServerMode = "ok";
  const activeStreams = new Set<ActiveStream>();

  const server = createServer((req, res) => {
    void handle(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    store,
    setMode(next) {
      mode = next;
      if (next !== "ok") {
        dropSyncStreams();
      }
    },
    dropSyncStreams,
    close: () => close(),
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (mode === "fail") {
        res.writeHead(503);
        res.end("unavailable");
        return;
      }
      if (mode === "unauthorized") {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      if (url.pathname === "/me") {
        const context: Context = { userId: "u1" };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(context));
        return;
      }
      const match = url.pathname.match(/^\/api\/client\/([^/]+)\/(sync|dispatch)$/);
      if (!match) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const clientId = match[1];
      const kind = match[2];

      if (kind === "sync") {
        const body = await readBody(req);
        const controller = new AbortController();
        const stream: ActiveStream = { controller, response: res };
        activeStreams.add(stream);
        res.on("close", () => {
          activeStreams.delete(stream);
          controller.abort();
        });
        const response = store.sync(new Uint8Array(body), clientId, controller.signal);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (!response.body) {
          res.end();
          return;
        }
        const reader = response.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.writableEnded && !res.destroyed) {
              res.write(Buffer.from(value));
            }
          }
        } finally {
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
        }
        return;
      }

      const bodyJson: unknown = JSON.parse((await readBody(req)).toString("utf8"));
      const response = store.dispatch(bodyJson, clientId, { userId: "u1" });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end(String(err));
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    }
  }

  function dropSyncStreams(): void {
    for (const stream of activeStreams) {
      stream.controller.abort();
    }
  }

  async function close(): Promise<void> {
    mode = "fail";
    dropSyncStreams();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
