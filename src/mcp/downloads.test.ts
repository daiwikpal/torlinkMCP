import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DownloadManager, type ManagerOptions } from "./downloads";
import type { FromWorker } from "./worker";

// A ChildProcess stand-in the manager drives through its public events.
class FakeChild extends EventEmitter {
  sent: unknown[] = [];
  connected = true;
  killed: string | null = null;
  exitCode: number | null = null;
  signalCode: string | null = null;
  pid = 12345;

  send(msg: unknown, cb?: () => void): boolean {
    this.sent.push(msg);
    cb?.();
    return true;
  }
  kill(sig?: string): boolean {
    this.killed = sig ?? "SIGTERM";
    return true;
  }
  emitMsg(msg: FromWorker): void {
    this.emit("message", msg);
  }
  emitExit(): void {
    this.exitCode = 0;
    this.connected = false;
    this.emit("exit", 0, null);
  }
}

function makeManager(over: ManagerOptions = {}) {
  const children: FakeChild[] = [];
  const manager = new DownloadManager({
    metadataTimeoutMs: 50,
    stallTimeoutMs: 50,
    exitGraceMs: 30,
    ...over,
    spawn: () => {
      const c = new FakeChild();
      children.push(c);
      return c as unknown as ChildProcess;
    },
  });
  return { manager, children };
}

const JOB = { magnet: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "X", dir: "/tmp/dl", trackers: [] };

describe("DownloadManager", () => {
  it("runs a download to completion only after the worker exits", async () => {
    const { manager, children } = makeManager();
    const started = manager.start(JOB);
    expect(started.ok).toBe(true);
    const id = started.ok ? started.id : "";
    const child = children[0]!;
    expect(child.sent[0]).toMatchObject({ type: "start", id });

    child.emitMsg({ type: "metadata", name: "X", totalBytes: 10, files: ["/tmp/dl/x.mkv"] });
    expect(manager.get(id)?.state).toBe("downloading");

    let waiter: string | null = null;
    void manager.waitFinished(id, 5000).then((s) => (waiter = s?.state ?? null));
    child.emitMsg({ type: "done", files: ["/tmp/dl/x.mkv"] });
    // `done` alone is not completed: the worker must be gone first.
    expect(manager.get(id)?.state).toBe("finishing");
    await new Promise((r) => setTimeout(r, 10));
    expect(waiter).toBeNull();

    child.emitExit();
    await new Promise((r) => setTimeout(r, 0));
    expect(manager.get(id)?.state).toBe("completed");
    expect(waiter).toBe("completed");
    expect(manager.get(id)?.files).toEqual(["/tmp/dl/x.mkv"]);
  });

  it("SIGKILLs a worker that stays after done, and still reports completed", async () => {
    const { manager, children } = makeManager();
    const id = (manager.start(JOB) as { id: string }).id;
    const child = children[0]!;
    child.emitMsg({ type: "done", files: [] });
    await new Promise((r) => setTimeout(r, 40));
    expect(child.killed).toBe("SIGKILL");
    child.emitExit();
    expect(manager.get(id)?.state).toBe("completed");
  });

  it("fails a worker that exits without done", async () => {
    const { manager, children } = makeManager();
    const id = (manager.start(JOB) as { id: string }).id;
    children[0]!.emitExit();
    const s = manager.get(id)!;
    expect(s.state).toBe("failed");
    expect(s.error).toContain("exited");
  });

  it("carries a worker's own error message through its exit", async () => {
    const { manager, children } = makeManager();
    const id = (manager.start(JOB) as { id: string }).id;
    const child = children[0]!;
    child.emitMsg({ type: "error", message: "no peers" });
    child.emitExit();
    expect(manager.get(id)).toMatchObject({ state: "failed", error: "no peers" });
  });

  it("fails on the metadata timeout", async () => {
    const { manager, children } = makeManager();
    const id = (manager.start(JOB) as { id: string }).id;
    await new Promise((r) => setTimeout(r, 60));
    children[0]!.emitExit();
    const s = manager.get(id)!;
    expect(s.state).toBe("failed");
    expect(s.error).toContain("metadata");
  });

  it("fails a worker that goes silent after metadata, no progress needed", async () => {
    const { manager, children } = makeManager({ stallTimeoutMs: 40 });
    const id = (manager.start(JOB) as { id: string }).id;
    const child = children[0]!;
    child.emitMsg({ type: "metadata", name: "X", totalBytes: 10, files: [] });
    // Nothing arrives at all: the stall watch is the manager's own timer.
    await new Promise((r) => setTimeout(r, 60));
    child.emitExit();
    const s = manager.get(id)!;
    expect(s.state).toBe("failed");
    expect(s.error).toContain("no progress");
  });

  it("re-arms the stall watch while bytes still grow", async () => {
    const { manager, children } = makeManager({ stallTimeoutMs: 60 });
    const id = (manager.start(JOB) as { id: string }).id;
    const child = children[0]!;
    child.emitMsg({ type: "metadata", name: "X", totalBytes: 100, files: [] });
    for (const bytes of [10, 20, 30]) {
      await new Promise((r) => setTimeout(r, 40));
      child.emitMsg({ type: "progress", percent: bytes, bytes, speed: 1, peers: 1 });
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(manager.get(id)?.state).toBe("downloading");
    await new Promise((r) => setTimeout(r, 50));
    child.emitExit();
    expect(manager.get(id)?.state).toBe("failed");
  });

  it("settles a spawn failure without waiting for an exit", async () => {
    const { manager, children } = makeManager();
    const id = (manager.start(JOB) as { id: string }).id;
    const child = children[0]!;
    (child as { pid: number | undefined }).pid = undefined;
    child.emit("error", new Error("spawn ENOENT"));
    const s = manager.get(id)!;
    expect(s.state).toBe("failed");
    expect(s.error).toContain("ENOENT");
  });

  it("does not settle a 'done' without a real exit", async () => {
    const { manager, children } = makeManager({ exitGraceMs: 30 });
    const id = (manager.start(JOB) as { id: string }).id;
    const child = children[0]!;
    child.emitMsg({ type: "done", files: [] });
    // Well past the grace: SIGKILL went out, but only the exit reports.
    await new Promise((r) => setTimeout(r, 100));
    expect(child.killed).toBe("SIGKILL");
    expect(manager.get(id)?.state).toBe("finishing");
    child.emitExit();
    expect(manager.get(id)?.state).toBe("completed");
  });

  it("cancels, is idempotent, and leaves a completed download alone", async () => {
    const { manager, children } = makeManager();
    const id = (manager.start(JOB) as { id: string }).id;
    const child = children[0]!;
    manager.cancel(id);
    expect(child.sent.some((m) => (m as { type: string }).type === "cancel")).toBe(true);
    child.emitExit();
    expect(manager.get(id)?.state).toBe("cancelled");
    expect(manager.cancel(id)?.state).toBe("cancelled");
  });

  it("keeps a completed download completed when a cancel races its done", async () => {
    const { manager, children } = makeManager();
    const id = (manager.start(JOB) as { id: string }).id;
    const child = children[0]!;
    child.emitMsg({ type: "done", files: [] });
    manager.cancel(id);
    child.emitExit();
    expect(manager.get(id)?.state).toBe("completed");
  });

  it("refuses a duplicate info hash while one is active, then allows a restart", async () => {
    const { manager, children } = makeManager();
    const first = manager.start(JOB) as { id: string };
    const again = manager.start(JOB);
    expect(again).toMatchObject({ ok: false });
    expect((again as { error: string }).error).toContain(first.id);
    children[0]!.emitExit();
    expect(manager.start(JOB).ok).toBe(true);
  });

  it("refuses a fourth concurrent download", async () => {
    const { manager } = makeManager({ maxActive: 3 });
    const hash = (n: number) => `${String(n).padStart(40, "0")}`;
    for (let i = 1; i <= 3; i++) {
      expect(manager.start({ ...JOB, infoHash: hash(i) }).ok).toBe(true);
    }
    const fourth = manager.start({ ...JOB, infoHash: hash(4) });
    expect(fourth.ok).toBe(false);
  });

  it("waitFinished returns live status after the timeout and null for unknown ids", async () => {
    const { manager, children } = makeManager();
    const id = (manager.start(JOB) as { id: string }).id;
    children[0]!.emitMsg({ type: "metadata", name: "X", totalBytes: 10, files: [] });
    const s = await manager.waitFinished(id, 30);
    expect(s?.state).toBe("downloading");
    expect(await manager.waitFinished("nope", 10)).toBeNull();
  });
});
