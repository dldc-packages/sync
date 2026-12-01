import { describe, expect, it } from "vitest";
import { createNodeLock } from "./nodeLock.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("createNodeLock", () => {
  it("serializes tasks with the same name", async () => {
    const lock = createNodeLock();
    const events: string[] = [];

    await Promise.all([
      lock("storage", async () => {
        events.push("first:start");
        await sleep(20);
        events.push("first:end");
      }),
      lock("storage", async () => {
        events.push("second:start");
        events.push("second:end");
      }),
    ]);

    expect(events).toEqual(["first:start", "first:end", "second:start", "second:end"]);
  });

  it("does not serialize different names", async () => {
    const lock = createNodeLock();
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = lock("a", async () => {
      events.push("a:start");
      await gate;
      events.push("a:end");
    });
    const second = lock("b", async () => {
      events.push("b:ran");
    });

    // `b` must run while `a` is still holding its own name's lock.
    await second;
    expect(events).toEqual(["a:start", "b:ran"]);
    release();
    await first;
    expect(events).toEqual(["a:start", "b:ran", "a:end"]);
  });

  it("recovers after a rejected task", async () => {
    const lock = createNodeLock();

    await expect(
      lock("storage", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    await expect(lock("storage", async () => "ok")).resolves.toBe("ok");
  });

  it("returns the task result and keeps FIFO order across rejections", async () => {
    const lock = createNodeLock();
    const events: string[] = [];

    const failing = lock("storage", async () => {
      events.push("first");
      throw new Error("first failed");
    });
    const passing = lock("storage", async () => {
      events.push("second");
      return 42;
    });

    await expect(failing).rejects.toThrow("first failed");
    await expect(passing).resolves.toBe(42);
    expect(events).toEqual(["first", "second"]);
  });
});
