import { promises as fs } from "node:fs";
import path from "node:path";
import { TorrentEngine } from "../download/engine";

// One download per process, forked by the mcp server (downloads.ts). The job
// arrives over IPC, everything else talks the same way; stderr is inherited so
// a webtorrent complaint lands in the server's log, not on the protocol wire.
export type ToWorker =
  | { type: "start"; id: string; magnet: string; dir: string; trackers: string[] }
  | { type: "cancel" };

export type FromWorker =
  | { type: "metadata"; name: string; totalBytes: number; files: string[] }
  | {
      type: "progress";
      percent: number;
      bytes: number;
      speed: number;
      peers: number;
      etaSeconds?: number;
    }
  | { type: "done"; files: string[] }
  | { type: "error"; message: string };

// engine.close() can sit in webtorrent's teardown for as long as it likes; the
// worker's contract with the manager is to be gone, so its last wait is bounded.
const CLOSE_LIMIT_MS = 5_000;

function send(msg: FromWorker): Promise<void> {
  return new Promise((resolve) => {
    try {
      if (!process.send || !process.connected) return resolve();
      // The callback fires once the message is flushed: exiting before then
      // can drop it, and done is the whole point of the run.
      process.send(msg, undefined, undefined, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function closeWithin(engine: TorrentEngine, limitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
    timer.unref();
  });
  await Promise.race([engine.close(), limit]);
  clearTimeout(timer);
}

// Every file must land inside the download dir: a crafted torrent name
// ("../../x") would otherwise write anywhere on disk.
function inside(dir: string, rel: string): string | null {
  const abs = path.resolve(dir, rel);
  const rel2 = path.relative(dir, abs);
  if (rel2.startsWith("..") || path.isAbsolute(rel2)) return null;
  return abs;
}

export async function runMcpWorker(): Promise<number> {
  if (!process.send) {
    console.error("mcp-worker: no IPC channel (started by the mcp server, not a user)");
    return 1;
  }

  // One persistent listener for the process's whole life, attached before the
  // first await: IPC messages queued behind 'start' are emitted synchronously
  // after it — before any promise continuation could attach a listener — so a
  // 'cancel' riding in the same batch would be lost and the download would run
  // forever with nobody listening.
  let startResolve: (() => void) | null = null;
  const inbox: ToWorker[] = [];
  let cancelled = false;
  // finish is reassigned once there is an engine to close; before that, leaving
  // is just exiting.
  let finish: (exitCode: number) => Promise<void> = async (code) => process.exit(code);
  const onCancel = (): void => {
    cancelled = true;
    startResolve?.();
    void finish(0);
  };
  process.on("message", (msg: ToWorker) => {
    if (msg.type === "cancel") onCancel();
    else {
      inbox.push(msg);
      startResolve?.();
    }
  });
  // The server is gone or closing; nobody is coming to collect the result.
  process.on("disconnect", onCancel);
  process.on("SIGINT", onCancel);
  process.on("SIGTERM", onCancel);

  await new Promise<void>((resolve) => {
    startResolve = resolve;
  });
  startResolve = null;
  const start = inbox[0];
  if (!start || start.type !== "start" || cancelled) return 0;

  // stderr is inherited by the server; a debug line is the only sanctioned
  // place to learn the worker's pid from outside.
  console.error(`mcp-worker: pid ${process.pid} ${start.id}`);

  const dir = path.resolve(start.dir);
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (e) {
    await send({ type: "error", message: e instanceof Error ? e.message : String(e) });
    return 1;
  }
  if (cancelled || !process.connected) return 0;

  const engine = new TorrentEngine();
  let done = false;
  let files: string[] | null = null;
  let failed: string | null = null;
  let progressTimer: ReturnType<typeof setInterval> | null = null;

  const report = (): void => {
    const s = engine.stats(start.id);
    if (!s) return;
    void send({
      type: "progress",
      percent: Math.round(s.progress * 1000) / 10,
      bytes: s.downloaded,
      speed: s.speed,
      peers: s.peers,
      ...(Number.isFinite(s.timeRemaining) && s.timeRemaining > 0
        ? { etaSeconds: Math.round(s.timeRemaining / 1000) }
        : {}),
    });
  };

  // The finish path runs once whether the end was done, error, cancel or
  // disconnect: the parent hears the terminal message first, then we let go.
  let finishing = false;
  finish = async (exitCode: number): Promise<void> => {
    if (finishing) return;
    finishing = true;
    if (progressTimer) clearInterval(progressTimer);
    if (done && files) await send({ type: "done", files });
    else if (!cancelled && failed !== null) await send({ type: "error", message: failed });
    await closeWithin(engine, CLOSE_LIMIT_MS);
    process.exit(exitCode);
  };

  const resolveFiles = (): boolean => {
    const resolved = engine.filePaths(start.id).map((rel) => inside(dir, rel));
    if (resolved.some((abs) => abs === null)) {
      failed = "torrent writes outside its download folder";
      return false;
    }
    files = resolved as string[];
    return true;
  };

  try {
    engine.add(start.id, start.magnet, dir, {
      onMetadata: (meta) => {
        if (!resolveFiles()) {
          void finish(1);
          return;
        }
        void send({
          type: "metadata",
          name: meta.name,
          totalBytes: meta.total,
          files: files!,
        });
        progressTimer = setInterval(report, 1000);
        progressTimer.unref();
      },
      onDone: () => {
        // Repeat finishes (metadata re-announce after a recheck) must not send
        // done twice.
        if (done) return;
        // Data already on disk can finish before a files list was ever sent.
        if (files === null && !resolveFiles()) {
          void finish(1);
          return;
        }
        done = true;
        void finish(0);
      },
      onError: (message) => {
        failed = message;
        void finish(1);
      },
    }, start.trackers);
  } catch (e) {
    // A client that will not construct throws synchronously; say so instead of
    // leaving the parent to guess from a bare exit.
    await send({ type: "error", message: e instanceof Error ? e.message : String(e) });
    return 1;
  }

  // The engine owns the event loop from here; finish() is what leaves.
  return new Promise<number>(() => {});
}
