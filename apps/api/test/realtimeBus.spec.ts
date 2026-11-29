import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A single Redis Stream with the one semantic that matters here: "$" means "entries added after this XREAD call",
 * so an entry added between two calls that both pass "$" is never delivered.
 */
const stream = vi.hoisted(() => {
  const entries: Array<[string, string[]]> = [];
  return {
    entries,
    reads: [] as string[],
    /** Runs after a blocking read times out empty, before the reader can issue the next one. */
    afterIdleRead: null as null | (() => void),
    add(value: string) {
      entries.push([`${entries.length + 1}-0`, ["e", value]]);
    }
  };
});

vi.mock("ioredis", () => ({
  default: class {
    async xadd(...args: string[]) {
      stream.add(args.at(-1)!);
    }
    async xrevrange() {
      return stream.entries.slice(-1);
    }
    async xread(...args: Array<string | number>) {
      const from = String(args.at(-1));
      stream.reads.push(from);
      const after = from === "$" ? stream.entries.length : Number(from.split("-")[0]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const found = stream.entries.slice(after);
      if (found.length > 0) return [["syncspace:events", found]];
      const hook = stream.afterIdleRead;
      stream.afterIdleRead = null;
      hook?.();
      return null;
    }
    disconnect() {}
    async quit() {}
  }
}));

const { RealtimeBus } = await import("../src/realtime/realtimeBus.service.js");

const event = (sessionId: string) => ({ type: "session.revoked" as const, userId: "u", sessionId });
let bus: InstanceType<typeof RealtimeBus> | undefined;

afterEach(async () => {
  await bus?.onModuleDestroy();
  stream.entries.length = 0;
  stream.reads.length = 0;
  stream.afterIdleRead = null;
});

describe("RealtimeBus", () => {
  it("delivers an event published between two idle reads", async () => {
    bus = new RealtimeBus({ REDIS_URL: "redis://unused" });
    const received: string[] = [];
    stream.afterIdleRead = () => stream.add(JSON.stringify({ instanceId: "other", event: event("in-the-gap") }));
    bus.subscribe(({ event: seen }) => seen.type === "session.revoked" && received.push(seen.sessionId));
    await vi.waitFor(() => expect(received).toEqual(["in-the-gap"]), { timeout: 500 });
  });

  it("does not replay events that were published before it subscribed", async () => {
    stream.add(JSON.stringify({ instanceId: "other", event: event("old") }));
    bus = new RealtimeBus({ REDIS_URL: "redis://unused" });
    const received: string[] = [];
    bus.subscribe(({ event: seen }) => seen.type === "session.revoked" && received.push(seen.sessionId));
    await vi.waitFor(() => expect(stream.reads.length).toBeGreaterThan(1));
    await bus.publish(event("new"));
    await vi.waitFor(() => expect(received).toEqual(["new"]), { timeout: 500 });
  });
});
