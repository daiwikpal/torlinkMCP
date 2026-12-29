import { fork, type ChildProcess } from "node:child_process";
import type { FromWorker, ToWorker } from "./worker";

// The lifecycle of one mcp download: a forked `mcp-worker` process that owns
// the WebTorrent client and is expected to be gone the moment the download is.
// The server never opens a torrent itself, so up to three of these can share
// the fixed peer and DHT ports only if none of them inherit them.
export type DownloadState =
  | "starting"
  | "downloading"
  | "finishing"
  | "completed"
  | "failed"
  | "cancelled";

export interface DownloadStatus {
  id: string;
  name: string | null;
  dir: string;
  state: DownloadState;
  percent: number;
  bytes: number;
  speed: number;
  peers: number;
  etaSeconds?: number;
  files?: string[];
  error?: string;
}

export type Spawn = (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;

export interface ManagerOptions {
  spawn?: Spawn;
  metadataTimeoutMs?: number;
  stallTimeoutMs?: number;
  exitGraceMs?: number;
  maxActive?: number;
}

const TERMINAL: ReadonlySet<DownloadState> = new Set(["completed", "failed", "cancelled"]);

// The env a worker gets: everything the server has, minus the fixed ports.
// Three workers on one --peer-port would fight over it; TORLINK_INTERFACE
// stays so a VPN bind holds.
const workerEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.TORLINK_PEER_PORT;
  delete env.TORLINK_DHT_PORT;
  return env;
};

const realSpawn: Spawn = (args, env) =>
  // argv[1], not a path we compute: under tsx it is src/index.tsx run through
  // the inherited execArgv hooks, under dist it is cli.cjs, whose WebRTC
  // fallback the worker needs as much as the server did.
  fork(process.argv[1]!, args, {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    env,
  });

interface Entry {
  status: DownloadStatus;
  child: ChildProcess | null;
  magnet: string;
  infoHash: string;
  sentDone: boolean;
  sentError: string | null;
  // fail() marked this entry: the coming exit is the failure's, not a cancel's.
  failMessage: string | null;
  cancelRequested: boolean;
  lastBytes: number;
  metadataTimer: ReturnType<typeof setTimeout> | null;
  // Manager-side stall watch: the worker may stop sending progress entirely
  // (interface down, wedged), so silence cannot rely on progress arriving.
  stallTimer: ReturnType<typeof setTimeout> | null;
  waiters: { resolve: (s: DownloadStatus) => void; timer: ReturnType<typeof setTimeout> }[];
  exitTimer: ReturnType<typeof setTimeout> | null;
}

export class DownloadManager {
  private readonly spawn: Spawn;
  private readonly metadataTimeoutMs: number;
  private readonly stallTimeoutMs: number;
  private readonly exitGraceMs: number;
  private readonly maxActive: number;
  private readonly downloads = new Map<string, Entry>();
  private readonly activeByHash = new Map<string, string>();
  private seq = 0;

  constructor(opts: ManagerOptions = {}) {
    this.spawn = opts.spawn ?? realSpawn;
    this.metadataTimeoutMs = opts.metadataTimeoutMs ?? 3 * 60 * 1000;
    this.stallTimeoutMs = opts.stallTimeoutMs ?? 20 * 60 * 1000;
    this.exitGraceMs = opts.exitGraceMs ?? 10_000;
    this.maxActive = opts.maxActive ?? 3;
  }

  private activeCount(): number {
    let n = 0;
    for (const e of this.downloads.values()) if (!TERMINAL.has(e.status.state)) n++;
    return n;
  }

  // Errors are returned, not thrown: the tool turns them into isError text.
  start(job: {
    magnet: string;
    infoHash: string;
    name: string;
    dir: string;
    trackers: string[];
  }): { ok: true; id: string } | { ok: false; error: string } {
    const existing = this.activeByHash.get(job.infoHash);
    if (existing !== undefined) {
      return { ok: false, error: `already downloading as ${existing}` };
    }
    if (this.activeCount() >= this.maxActive) {
      return { ok: false, error: `${this.maxActive} downloads already active; wait for one to finish` };
    }

    const id = `dl-${++this.seq}-${job.infoHash.slice(0, 8)}`;
    const entry: Entry = {
      status: {
        id,
        name: job.name || null,
        dir: job.dir,
        state: "starting",
        percent: 0,
        bytes: 0,
        speed: 0,
        peers: 0,
      },
      child: null,
      magnet: job.magnet,
      infoHash: job.infoHash,
      sentDone: false,
      sentError: null,
      failMessage: null,
      cancelRequested: false,
      lastBytes: 0,
      metadataTimer: null,
      stallTimer: null,
      waiters: [],
      exitTimer: null,
    };
    this.downloads.set(id, entry);
    this.activeByHash.set(job.infoHash, id);

    let child: ChildProcess;
    try {
      child = this.spawn(["mcp-worker"], workerEnv());
    } catch (e) {
      this.fail(entry, e instanceof Error ? e.message : String(e));
      return { ok: false, error: entry.status.error! };
    }
    entry.child = child;

    child.on("message", (msg: FromWorker) => this.onMessage(entry, msg));
    child.on("error", (err) => {
      // pid unset means the spawn itself failed: there is no exit event to
      // wait for, so the failure settles here.
      if (child.pid === undefined) entry.child = null;
      this.fail(entry, err.message);
    });
    child.on("exit", () => this.onExit(entry));

    // The worker times out its own way if the start message never lands; a
    // dead channel is reported rather than thrown through.
    this.tell(child, { type: "start", id, magnet: job.magnet, dir: job.dir, trackers: job.trackers });

    entry.metadataTimer = setTimeout(() => {
      if (entry.status.state === "starting") {
        this.fail(entry, `no metadata after ${Math.round(this.metadataTimeoutMs / 1000)}s`);
      }
    }, this.metadataTimeoutMs);
    entry.metadataTimer.unref?.();

    return { ok: true, id };
  }

  get(id: string): DownloadStatus | null {
    const e = this.downloads.get(id);
    return e ? { ...e.status } : null;
  }

  // Resolves once the download is terminal, or after timeoutMs with the live
  // status. Terminal state is settled by the child's exit alone.
  waitFinished(id: string, timeoutMs: number): Promise<DownloadStatus | null> {
    const e = this.downloads.get(id);
    if (!e) return Promise.resolve(null);
    if (TERMINAL.has(e.status.state)) return Promise.resolve({ ...e.status });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        e.waiters = e.waiters.filter((w) => w.resolve !== resolve);
        resolve({ ...e.status });
      }, timeoutMs);
      timer.unref?.();
      e.waiters.push({ resolve, timer });
    });
  }

  // Safe twice, and after the end: the second call just reports the state.
  cancel(id: string): DownloadStatus | null {
    const e = this.downloads.get(id);
    if (!e) return null;
    if (TERMINAL.has(e.status.state)) return { ...e.status };
    e.cancelRequested = true;
    this.clearTimers(e);
    if (e.child) this.tell(e.child, { type: "cancel" });
    this.beginExitWait(e);
    return { ...e.status };
  }

  // Server shutdown: workers watch their own disconnect, so this only nudges
  // the message through and lets the OS finish the job.
  cancelAll(): void {
    for (const e of this.downloads.values()) {
      if (TERMINAL.has(e.status.state)) continue;
      e.cancelRequested = true;
      this.clearTimers(e);
      if (e.child) this.tell(e.child, { type: "cancel" });
    }
  }

  private tell(child: ChildProcess, msg: ToWorker): void {
    try {
      if (child.connected) child.send(msg, () => {});
    } catch {}
  }

  private onMessage(e: Entry, msg: FromWorker): void {
    if (TERMINAL.has(e.status.state)) return;
    switch (msg.type) {
      case "metadata":
        e.status.state = "downloading";
        e.status.name = msg.name;
        e.status.files = msg.files;
        if (e.metadataTimer) {
          clearTimeout(e.metadataTimer);
          e.metadataTimer = null;
        }
        this.armStall(e);
        break;
      case "progress":
        e.status.state = "downloading";
        e.status.percent = msg.percent;
        e.status.bytes = msg.bytes;
        e.status.speed = msg.speed;
        e.status.peers = msg.peers;
        if (msg.etaSeconds !== undefined) e.status.etaSeconds = msg.etaSeconds;
        if (msg.bytes > e.lastBytes) {
          e.lastBytes = msg.bytes;
          this.armStall(e);
        }
        break;
      case "done":
        e.sentDone = true;
        e.status.state = "finishing";
        e.status.percent = 100;
        e.status.files = msg.files;
        this.clearTimers(e);
        this.beginExitWait(e);
        break;
      case "error":
        e.sentError = msg.message;
        this.clearTimers(e);
        this.beginExitWait(e);
        break;
    }
  }

  // Fresh watch on bytes moving: armed when the metadata lands and re-armed on
  // every increase, so a silent or hung worker fails even with nothing coming
  // in at all.
  private armStall(e: Entry): void {
    if (e.stallTimer) clearTimeout(e.stallTimer);
    e.stallTimer = setTimeout(() => {
      this.fail(e, `no progress for ${Math.round(this.stallTimeoutMs / 60000)}m`);
    }, this.stallTimeoutMs);
    e.stallTimer.unref?.();
  }

  private clearTimers(e: Entry): void {
    if (e.metadataTimer) clearTimeout(e.metadataTimer);
    e.metadataTimer = null;
    if (e.stallTimer) clearTimeout(e.stallTimer);
    e.stallTimer = null;
  }

  // After a terminal message (or a cancel) the worker gets a moment to leave
  // on its own, then a SIGKILL. The state then settles on its exit, whenever
  // it arrives — nothing else gets to call it.
  private beginExitWait(e: Entry): void {
    if (e.exitTimer || !e.child) return;
    e.exitTimer = setTimeout(() => {
      try {
        e.child?.kill("SIGKILL");
      } catch {}
    }, this.exitGraceMs);
    e.exitTimer.unref?.();
  }

  private onExit(e: Entry): void {
    e.child = null;
    if (e.exitTimer) {
      clearTimeout(e.exitTimer);
      e.exitTimer = null;
    }
    this.clearTimers(e);
    if (TERMINAL.has(e.status.state)) return;
    const s = e.status;
    if (e.sentDone) {
      s.state = "completed";
    } else if (e.failMessage !== null) {
      s.state = "failed";
      s.error = e.failMessage;
    } else if (e.cancelRequested) {
      s.state = "cancelled";
      if (e.sentError !== null) s.error = e.sentError;
    } else {
      s.state = "failed";
      s.error = e.sentError ?? "worker exited before the download finished";
    }
    this.activeByHash.delete(e.infoHash);
    this.settle(e);
  }

  // A failure with a live child still reports only from its exit: mark the
  // outcome the exit should land on and nudge the worker toward it. With no
  // child at all (spawn threw) there is nothing to wait for.
  private fail(e: Entry, message: string): void {
    if (TERMINAL.has(e.status.state)) return;
    e.failMessage ??= message;
    this.clearTimers(e);
    if (!e.child) {
      e.status.state = "failed";
      e.status.error = e.failMessage;
      this.activeByHash.delete(e.infoHash);
      this.settle(e);
      return;
    }
    this.tell(e.child, { type: "cancel" });
    this.beginExitWait(e);
  }

  private settle(e: Entry): void {
    const snapshot = { ...e.status };
    for (const w of e.waiters) {
      clearTimeout(w.timer);
      w.resolve(snapshot);
    }
    e.waiters = [];
  }
}
