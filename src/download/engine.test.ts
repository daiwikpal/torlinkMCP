import { EventEmitter } from "node:events";
import { describe, it, expect, vi, afterEach } from "vitest";
import type { InterfaceTable } from "../util/bind";
import { uninstallBindShim } from "../util/bind";

const constructorCalls: Record<string, unknown>[] = [];
const clients: FakeClient[] = [];

let failConstruct = false;

class FakeClient extends EventEmitter {
  torrentPort = 6881;
  listening = false;
  destroyed = false;
  on(event: string, listener: (...args: unknown[]) => void): this {
    return super.on(event, listener);
  }
  added: string[] = [];
  // The options of every add, and the torrent each returned.
  addedOpts: unknown[] = [];
  torrents: EventEmitter[] = [];
  constructor(opts?: Record<string, unknown>) {
    super();
    if (failConstruct) throw new Error("no native module");
    constructorCalls.push(opts ?? {});
    clients.push(this);
  }
  add(source: string, opts?: unknown): EventEmitter {
    this.added.push(source);
    this.addedOpts.push(opts);
    const torrent = Object.assign(new EventEmitter(), { wires: [] as { type: string }[] });
    this.torrents.push(torrent);
    return torrent;
  }
  destroy(cb?: () => void): void {
    this.destroyed = true;
    cb?.();
  }
}

vi.mock("webtorrent", () => ({ default: FakeClient }));

afterEach(() => {
  constructorCalls.length = 0;
  clients.length = 0;
  failConstruct = false;
  uninstallBindShim();
  vi.useRealTimers();
  vi.resetModules();
});

describe("TorrentEngine macOS port-5350 fix (#22)", () => {
  for (const [platform, natPmp] of [
    ["darwin", true],
    ["linux", false],
    ["win32", false],
  ] as const) {
    it(`${natPmp ? "passes" : "does not pass"} natPmp:false on ${platform}`, async () => {
      const { TorrentEngine } = await import("./engine");
      const original = process.platform;
      Object.defineProperty(process, "platform", { value: platform });
      try {
        const engine = new TorrentEngine();
        engine.add(
          "test-id",
          "magnet:?xt=urn:btih:0000000000000000000000000000000000000000",
          "/downloads",
          {},
        );
        await engine.close();
      } finally {
        Object.defineProperty(process, "platform", { value: original });
      }
      expect(constructorCalls).toHaveLength(1);
      if (natPmp) expect(constructorCalls[0]).toMatchObject({ natPmp: false });
      else expect(constructorCalls[0]).not.toHaveProperty("natPmp", false);
    });
  }

  it("stats(id) ignores getter errors and returns safe defaults", async () => {
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine();
    const fakeTorrent = new EventEmitter();
    Object.defineProperty(fakeTorrent, "progress", {
      get() {
        throw new Error("Metadata not ready");
      },
    });
    Object.defineProperty(fakeTorrent, "length", {
      get() {
        throw new Error("Metadata not ready");
      },
    });
    // Inject fakeTorrent directly into private torrents map
    (engine as unknown as { torrents: Map<string, unknown> }).torrents.set("bad-id", fakeTorrent);

    const result = engine.stats("bad-id");
    expect(result).not.toBeNull();
    expect(result?.progress).toBe(0);
    expect(result?.total).toBe(0);
    await engine.close();
  });
});

describe("TorrentEngine.filePaths", () => {
  it("lists a torrent's file paths, and nothing for an unknown id", async () => {
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine();
    const fakeTorrent = Object.assign(new EventEmitter(), {
      files: [{ path: "Course/1.mp4" }, { path: "Course/2.mp4" }],
    });
    (engine as unknown as { torrents: Map<string, unknown> }).torrents.set("course", fakeTorrent);

    expect(engine.filePaths("course")).toEqual(["Course/1.mp4", "Course/2.mp4"]);
    expect(engine.filePaths("missing")).toEqual([]);
    await engine.close();
  });
});

describe("TorrentEngine uTP opt-out (TORLINK_NO_UTP)", () => {
  it("leaves uTP on by default, the way other BitTorrent clients ship it", async () => {
    const { TorrentEngine } = await import("./engine");
    const original = process.env.TORLINK_NO_UTP;
    delete process.env.TORLINK_NO_UTP;
    try {
      const engine = new TorrentEngine();
      engine.add(
        "test-id",
        "magnet:?xt=urn:btih:0000000000000000000000000000000000000000",
        "/downloads",
        {},
      );
      await engine.close();
    } finally {
      if (original === undefined) delete process.env.TORLINK_NO_UTP;
      else process.env.TORLINK_NO_UTP = original;
    }
    expect(constructorCalls).toHaveLength(1);
    expect(constructorCalls[0]).not.toHaveProperty("utp", false);
  });

  it("passes utp:false when TORLINK_NO_UTP is set, so utp-native cannot exhaust sockets", async () => {
    const { TorrentEngine } = await import("./engine");
    const original = process.env.TORLINK_NO_UTP;
    process.env.TORLINK_NO_UTP = "1";
    try {
      const engine = new TorrentEngine();
      engine.add(
        "test-id",
        "magnet:?xt=urn:btih:0000000000000000000000000000000000000000",
        "/downloads",
        {},
      );
      await engine.close();
    } finally {
      if (original === undefined) delete process.env.TORLINK_NO_UTP;
      else process.env.TORLINK_NO_UTP = original;
    }
    expect(constructorCalls).toHaveLength(1);
    expect(constructorCalls[0]).toMatchObject({ utp: false });
  });
});

function table(entries: Record<string, string>): InterfaceTable {
  const t: InterfaceTable = {};
  for (const [name, address] of Object.entries(entries)) {
    t[name] = [{ address, netmask: "255.255.255.0", family: "IPv4", mac: "0", internal: false, cidr: `${address}/24` }];
  }
  return t;
}

const MAGNET = "magnet:?xt=urn:btih:0000000000000000000000000000000000000000";
const RESUME_SETTLE_MS = 3000;

describe("TorrentEngine fixed ports (#164)", () => {
  it("passes the peer and DHT ports through as torrentPort and dhtPort", async () => {
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine({ peerPort: 51413, dhtPort: 6881 });
    engine.add("test-id", MAGNET, "/downloads", {});
    await engine.close();
    expect(constructorCalls[0]).toMatchObject({ torrentPort: 51413, dhtPort: 6881 });
  });

  it("leaves the ports to webtorrent when none are given", async () => {
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine();
    engine.add("test-id", MAGNET, "/downloads", {});
    await engine.close();
    expect(constructorCalls[0]).not.toHaveProperty("torrentPort");
    expect(constructorCalls[0]).not.toHaveProperty("dhtPort");
    expect(constructorCalls[0]).toMatchObject({ secure: 0 });
  });
});

describe("TorrentEngine client identity", () => {
  it("names itself to trackers and peers", async () => {
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine();
    engine.add("test-id", MAGNET, "/downloads", {});
    const { peerId, userAgent } = constructorCalls[0] as { peerId: Uint8Array; userAgent: string };
    expect(peerId).toHaveLength(20);
    expect(Buffer.from(peerId).toString()).toMatch(/^-TK\d{4}-[\w-]{12}$/);
    expect(userAgent).toMatch(/^torlink\//);

    const wire = { extendedHandshake: {} as Record<string, unknown> };
    clients[0]!.torrents[0]!.emit("wire", wire);
    expect(wire.extendedHandshake.v).toBe(userAgent);
    await engine.close();
  });
});

describe("TorrentEngine bound to an interface (#164)", () => {
  it("turns off everything that would use another interface", async () => {
    vi.useFakeTimers();
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine({ interface: "wg0", interfaces: () => table({ wg0: "10.2.0.2" }) });
    engine.add("test-id", MAGNET, "/downloads", {});
    expect(constructorCalls[0]).toMatchObject({ secure: 0, lsd: false, natUpnp: false, natPmp: false, tracker: { wrtc: false } });
    await engine.close();
  });

  it("registers without attaching while the interface is down, then attaches when it comes up", async () => {
    vi.useFakeTimers();
    const { TorrentEngine } = await import("./engine");
    let current = table({ eth0: "192.168.1.2" });
    const engine = new TorrentEngine({
      interface: "wg0",
      interfaces: () => current,
      guardIntervalMs: 100,
    });
    engine.add("test-id", MAGNET, "/downloads", {});
    expect(constructorCalls).toHaveLength(0);
    expect(engine.stats("test-id")).toBeNull();

    current = table({ eth0: "192.168.1.2", wg0: "10.2.0.2" });
    await vi.advanceTimersByTimeAsync(100);
    // Up, but settling: nothing attached until the interface has held.
    expect(constructorCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(RESUME_SETTLE_MS);
    expect(constructorCalls).toHaveLength(1);
    expect(clients[0]?.added).toEqual([MAGNET]);
    await engine.close();
  });

  it("tears the client down when the interface drops and re-attaches everything on its return", async () => {
    vi.useFakeTimers();
    const { TorrentEngine } = await import("./engine");
    let current = table({ wg0: "10.2.0.2" });
    const engine = new TorrentEngine({ interface: "wg0", interfaces: () => current, guardIntervalMs: 100 });
    engine.add("keep", MAGNET, "/downloads", {});
    engine.add("drop", MAGNET, "/downloads", {});
    expect(clients[0]?.added).toEqual([MAGNET, MAGNET]);

    current = table({});
    await vi.advanceTimersByTimeAsync(100);
    expect(clients[0]?.destroyed).toBe(true);
    expect(engine.stats("keep")).toBeNull();
    // Added while down: must come up with the rest.
    engine.add("late", MAGNET, "/downloads", {});

    current = table({ wg0: "10.2.0.9" });
    await vi.advanceTimersByTimeAsync(100 + RESUME_SETTLE_MS);
    expect(clients).toHaveLength(2);
    expect(clients[1]?.added).toEqual([MAGNET, MAGNET, MAGNET]);
    await engine.close();
  });

  it("does not re-attach while the interface is still bouncing", async () => {
    vi.useFakeTimers();
    const { TorrentEngine } = await import("./engine");
    let current = table({ wg0: "10.2.0.2" });
    const engine = new TorrentEngine({ interface: "wg0", interfaces: () => current, guardIntervalMs: 100 });
    engine.add("test-id", MAGNET, "/downloads", {});
    expect(clients).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      current = table({});
      await vi.advanceTimersByTimeAsync(100);
      current = table({ wg0: "10.2.0.2" });
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(clients).toHaveLength(1);
    expect(engine.stats("test-id")).toBeNull();
    await vi.advanceTimersByTimeAsync(RESUME_SETTLE_MS);
    expect(clients).toHaveLength(2);
    expect(clients[1]?.added).toEqual([MAGNET]);
    await engine.close();
  });

  it("reports a fatal client error through onError and drops the dead client", async () => {
    vi.useFakeTimers();
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine({ peerPort: 51413 });
    const onError = vi.fn();
    engine.add("test-id", MAGNET, "/downloads", { onError });
    const client = clients[0]!;
    client.destroyed = true;
    client.emit("error", new Error("listen EADDRINUSE: address already in use :::51413"));
    expect(onError).toHaveBeenCalledWith("listen EADDRINUSE: address already in use :::51413");
    expect(engine.stats("test-id")).toBeNull();

    // The next add builds a fresh client rather than reusing the corpse.
    engine.add("next", MAGNET, "/downloads", {});
    expect(clients).toHaveLength(2);
    expect(clients[1]?.added).toEqual([MAGNET]);
    await engine.close();
  });
});

describe("TorrentEngine client construction failures (#164)", () => {
  it("still throws from add() on the caller's stack, and forgets the torrent", async () => {
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine();
    failConstruct = true;
    const onError = vi.fn();
    expect(() => engine.add("test-id", MAGNET, "/downloads", { onError })).toThrow("no native module");
    expect(onError).not.toHaveBeenCalled();
    failConstruct = false;
    await engine.close();
  });

  it("reports it through onError when it happens on a reconnect, off any caller's stack", async () => {
    vi.useFakeTimers();
    const { TorrentEngine } = await import("./engine");
    let current = table({});
    const engine = new TorrentEngine({ interface: "wg0", interfaces: () => current, guardIntervalMs: 100 });
    const onError = vi.fn();
    engine.add("test-id", MAGNET, "/downloads", { onError });
    failConstruct = true;
    current = table({ wg0: "10.2.0.2" });
    await vi.advanceTimersByTimeAsync(100 + RESUME_SETTLE_MS);
    expect(onError).toHaveBeenCalledWith("no native module");
    await engine.close();
  });
});

describe("TorrentEngine and a torrent's tracker", () => {
  // A torrent as far as the test needs one: its tracker, and a destroy that
  // sends the library's own stop the way webtorrent does.
  const live = (torrent: EventEmitter, said: string[]): void => {
    const tracker = { stop: () => void said.push("stopped") };
    Object.assign(torrent, {
      received: 0,
      discovery: { tracker, complete: () => void said.push("completed") },
      destroy: (cb?: () => void) => {
        said.push("destroyed");
        tracker.stop();
        cb?.();
      },
    });
  };

  it("sends the stop itself, before the torrent is destroyed, and keeps the library's from following", async () => {
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine();
    engine.add("a", MAGNET, "/downloads", {});
    const said: string[] = [];
    live(clients[0]!.torrents[0]!, said);
    await engine.close();
    expect(said).toEqual(["stopped", "destroyed"]);
  });
});

describe("TorrentEngine.close", () => {
  it("resolves right away when no client was ever built", async () => {
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine();
    await expect(engine.close()).resolves.toBeUndefined();
  });

  it("waits for the client to let go", async () => {
    const { TorrentEngine } = await import("./engine");
    const engine = new TorrentEngine();
    engine.add("x", "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "/downloads", {});
    const closed = engine.close();
    expect(clients[0]!.destroyed).toBe(false);
    await closed;
    expect(clients[0]!.destroyed).toBe(true);
  });
});
