import { execSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebTorrent from "webtorrent";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";

// End to end with real processes: a local-only WebTorrent seeder (no DHT, no
// tracker, no LSD, plaintext handshake) serves one generated file; the mcp
// server and its mcp-worker children are real forks. The swarm never leaves
// this machine. The seeder is throttled so an 8MB payload spends seconds in
// flight — enough to cancel or kill it mid-transfer rather than racing the
// end.
const REPO = path.resolve(__dirname, "..", "..");
const FILE_BYTES = 8 * 1024 * 1024;
const TIMEOUT = 120_000;

let seeder: WebTorrent;
let seedDir: string;
let magnet: string;
let payload: Buffer;

const tmpDirs: string[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await cond()) return;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

// One state dir per scenario: config.json picks the download folder, and the
// queue/history/seeds files the worker must never write live next to it.
async function makeState(): Promise<{ stateDir: string; downloadDir: string }> {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "torlink-mcp-state-"));
  const downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), "torlink-mcp-dl-"));
  tmpDirs.push(stateDir, downloadDir);
  await fs.mkdir(path.join(stateDir, "config"), { recursive: true });
  await fs.writeFile(
    path.join(stateDir, "config", "config.json"),
    JSON.stringify({ downloadDir }),
  );
  return { stateDir, downloadDir };
}

interface Running {
  client: Client;
  transport: StdioClientTransport;
  stderr: string[];
  close: () => Promise<void>;
}

async function startServer(
  stateDir: string,
  clientOptions: Record<string, unknown> = {},
): Promise<Running> {
  const stderr: string[] = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/index.ts", "mcp"],
    cwd: REPO,
    env: { ...process.env, TORLINK_STATE_DIR: stateDir },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr.push(...chunk.toString().split("\n").filter(Boolean));
  });
  const client = new Client(
    { name: "torlink-test", version: "0.0.1" },
    clientOptions as never,
  );
  await client.connect(transport);
  return {
    client,
    transport,
    stderr,
    close: async () => {
      await client.close().catch(() => {});
    },
  };
}

const workerPids = (stderr: string[]): number[] =>
  stderr
    .map((l) => /mcp-worker: pid (\d+)/.exec(l)?.[1])
    .filter((m): m is string => m !== undefined)
    .map(Number);

const struct = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, unknown>;

// A non-blocking status poll: wait_seconds 0 returns the live state.
async function statusOf(client: Client, id: string): Promise<Record<string, unknown>> {
  return struct(await client.callTool({ name: "get_download", arguments: { id, wait_seconds: 0 } }));
}

// Poll until the transfer is verifiably in flight (past 10%, still under
// 100%), so a cancel can never land on an already-finished download.
async function waitMidTransfer(client: Client, id: string): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  await waitFor(
    async () => {
      last = await statusOf(client, id);
      const pct = last.percent as number | undefined;
      return last.status === "downloading" && pct !== undefined && pct >= 10 && pct < 100;
    },
    30_000,
    `${id} mid-transfer`,
  );
  return last;
}

// Workers these tests forked (non-Windows). Anchored to the source entry: a real
// download runs from dist, and a shell can name mcp-worker in its own arguments.
function strayWorkers(): string[] {
  if (process.platform === "win32") return [];
  try {
    return execSync("ps -eo pid=,args=", { encoding: "utf8" })
      .split("\n")
      .filter((l) => /src\/index\.ts mcp-worker\s*$/.test(l));
  } catch {
    return [];
  }
}

async function findFile(dir: string, name: string): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const hit = await findFile(p, name);
      if (hit) return hit;
    } else if (e.name === name) return p;
  }
  return null;
}

beforeAll(async () => {
  seedDir = await fs.mkdtemp(path.join(os.tmpdir(), "torlink-mcp-seed-"));
  tmpDirs.push(seedDir);
  const filePath = path.join(seedDir, "payload.bin");
  payload = Buffer.allocUnsafe(FILE_BYTES);
  for (let i = 0; i < FILE_BYTES; i++) payload[i] = (i * 31 + 7) & 0xff;
  await fs.writeFile(filePath, payload);

  // ~1.5MB/s of upload: 8MB stays in flight for seconds.
  seeder = new WebTorrent({ dht: false, tracker: false, lsd: false, secure: 0, uploadLimit: 1_500_000 });
  await new Promise<void>((resolve) => seeder.once("listening", resolve));
  const port = seeder.torrentPort;
  await new Promise<void>((resolve) => {
    seeder.seed(filePath, { announce: [] }, (t) => {
      // x.pe points the worker's discovery straight at this seeder's port.
      magnet = `${t.magnetURI}&x.pe=127.0.0.1:${port}&x.pe=%5B%3A%3A1%5D%3A${port}`;
      resolve();
    });
  });
}, TIMEOUT);

afterAll(async () => {
  await new Promise<void>((r) => seeder.destroy(() => r()));
  for (const d of tmpDirs) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

describe("torlnk mcp (real processes)", () => {
  it("lists the four tools, downloads to completion, and the worker exits", async () => {
    const { stateDir } = await makeState();
    const s = await startServer(stateDir);
    try {
      const tools = await s.client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([
        "cancel_download",
        "get_download",
        "search_media",
        "start_download",
      ]);

      const started = await s.client.callTool({ name: "start_download", arguments: { id: magnet } });
      const id = struct(started).download_id as string;
      expect(id).toMatch(/^dl-\d+-[0-9a-f]{8}$/);
      // Clients that only show the text still learn where the file goes.
      const text = (started.content[0] as { text: string }).text;
      expect(text).toContain(id);
      expect(text).toContain("payload.bin");

      const done = await s.client.callTool({
        name: "get_download",
        arguments: { id, wait_seconds: 45 },
      });
      const body = struct(done);
      expect(body.status).toBe("completed");
      const files = body.files as string[];
      expect(files.length).toBeGreaterThan(0);
      const got = await fs.readFile(files.find((f) => f.endsWith("payload.bin"))!);
      expect(got.equals(payload)).toBe(true);

      // The worker process is gone once completed is reported.
      await waitFor(() => workerPids(s.stderr).every((p) => !pidAlive(p)), 10_000, "worker exit");

      // A second start of the same info hash reuses the data on disk.
      const again = await s.client.callTool({ name: "start_download", arguments: { id: magnet } });
      const id2 = struct(again).download_id as string;
      expect(id2).not.toBe(id);
      const done2 = await s.client.callTool({
        name: "get_download",
        arguments: { id: id2, wait_seconds: 45 },
      });
      expect(struct(done2).status).toBe("completed");

      // Nothing written to the shared TUI state.
      for (const f of ["queue.json", "history.json", "seeds.json"]) {
        expect(await fs.stat(path.join(stateDir, "data", f)).then(() => true, () => false)).toBe(false);
      }
    } finally {
      await s.close();
    }
  }, TIMEOUT);

  it("a mid-transfer cancel reports cancelled, keeps the partial file, and a restart resumes it", async () => {
    const { stateDir, downloadDir } = await makeState();
    const s = await startServer(stateDir);
    try {
      const started = await s.client.callTool({ name: "start_download", arguments: { id: magnet } });
      const id = struct(started).download_id as string;
      await waitMidTransfer(s.client, id);

      const cancelled = await s.client.callTool({ name: "cancel_download", arguments: { id } });
      // Strictly cancelled: it was mid-flight, never allowed to finish.
      expect(struct(cancelled).status).toBe("cancelled");
      await waitFor(() => workerPids(s.stderr).every((p) => !pidAlive(p)), 15_000, "worker exit");

      // The partial payload is still on disk for the next attempt.
      const partial = await findFile(downloadDir, "payload.bin");
      expect(partial).not.toBeNull();

      // Resumption proof: the seeder's uploaded delta over the restart is what
      // the client actually received — verified pieces never cross the wire.
      const uploadedBefore = seeder.torrents[0]!.uploaded;
      const again = await s.client.callTool({ name: "start_download", arguments: { id: magnet } });
      const id2 = struct(again).download_id as string;
      expect(id2).not.toBe(id);
      const done = await s.client.callTool({
        name: "get_download",
        arguments: { id: id2, wait_seconds: 45 },
      });
      const body = struct(done);
      expect(body.status).toBe("completed");
      const files = body.files as string[];
      const got = await fs.readFile(files.find((f) => f.endsWith("payload.bin"))!);
      expect(got.equals(payload)).toBe(true);
      expect(seeder.torrents[0]!.uploaded - uploadedBefore).toBeLessThan(FILE_BYTES);
    } finally {
      await s.close();
    }
  }, TIMEOUT);

  it("an immediate cancel settles cancelled well inside the kill grace", async () => {
    const { stateDir } = await makeState();
    const s = await startServer(stateDir);
    try {
      const started = await s.client.callTool({ name: "start_download", arguments: { id: magnet } });
      const id = struct(started).download_id as string;
      const t0 = Date.now();
      // The worker may not even have its folder yet; the cancel must still
      // reach it (listeners attach before the first await) rather than fall
      // through to the 10s SIGKILL.
      const cancelled = await s.client.callTool({ name: "cancel_download", arguments: { id } });
      expect(Date.now() - t0).toBeLessThan(8_000);
      expect(struct(cancelled).status).toBe("cancelled");
      await waitFor(() => workerPids(s.stderr).every((p) => !pidAlive(p)), 15_000, "worker exit");
    } finally {
      await s.close();
    }
  }, TIMEOUT);

  it("a tasks-capable client gets a task and polls it to completion", async () => {
    const { stateDir } = await makeState();
    const tasks = new TasksClientExtension();
    // Tasks ride on the 2026-era request envelope: the client must negotiate
    // it rather than stay on the default legacy 2025 opening.
    const s = await startServer(stateDir, {
      extensions: [tasks],
      versionNegotiation: { mode: "auto" },
    });
    try {
      const outcome = await tasks.callTool({ name: "start_download", arguments: { id: magnet } });
      expect(outcome.kind).toBe("task");
      if (outcome.kind !== "task") return;
      const terminal = await tasks.waitFor(outcome.task.taskId, {
        defaultPollIntervalMs: 500,
        pollIntervalMs: 200,
      });
      expect(terminal.status).toBe("completed");
      await waitFor(() => workerPids(s.stderr).every((p) => !pidAlive(p)), 10_000, "worker exit");
    } finally {
      await s.close();
    }
  }, TIMEOUT);

  it("every stdout line is JSON-RPC and the server exits when stdin ends", async () => {
    const { stateDir } = await makeState();
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "mcp"],
      { cwd: REPO, env: { ...process.env, TORLINK_STATE_DIR: stateDir }, stdio: ["pipe", "pipe", "pipe"] },
    );
    const lines: string[] = [];
    let buf = "";
    child.stdout!.on("data", (c: Buffer) => {
      buf += c.toString();
      const parts = buf.split("\n");
      buf = parts.pop()!;
      lines.push(...parts.filter(Boolean));
    });
    try {
      child.stdin!.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`,
      );
      child.stdin!.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`,
      );
      await waitFor(() => lines.length >= 2, 30_000, "server replies");
      for (const line of lines) {
        const msg = JSON.parse(line) as { jsonrpc?: string };
        expect(msg.jsonrpc).toBe("2.0");
      }
      child.stdin!.end();
      await waitFor(() => child.exitCode !== null, 10_000, "server exit");
      expect(child.exitCode).toBe(0);
    } finally {
      child.kill("SIGKILL");
    }
  }, TIMEOUT);

  it.skipIf(process.platform === "win32")(
    "killing the server mid-transfer takes the workers with it",
    async () => {
      const { stateDir } = await makeState();
      const s = await startServer(stateDir);
      const started = await s.client.callTool({ name: "start_download", arguments: { id: magnet } });
      const id = struct(started).download_id as string;
      // In flight, then the rug goes out.
      await waitMidTransfer(s.client, id);
      await waitFor(() => workerPids(s.stderr).length > 0, 15_000, "worker pid on stderr");
      // Proves the scan below can see a worker when there is one.
      expect(strayWorkers().length).toBeGreaterThan(0);
      const pids = workerPids(s.stderr);
      if (s.transport.pid) process.kill(s.transport.pid, "SIGKILL");
      await waitFor(() => pids.every((p) => !pidAlive(p)), 20_000, `worker ${id} to die`);
    },
    TIMEOUT,
  );

  it.skipIf(process.platform === "win32")(
    "killing the server before the worker announces itself leaves no orphan",
    async () => {
      const { stateDir } = await makeState();
      const s = await startServer(stateDir);
      // start_download returns the moment the fork is issued; the worker's
      // stderr line may not have arrived — kill in that window.
      await s.client.callTool({ name: "start_download", arguments: { id: magnet } });
      if (s.transport.pid) process.kill(s.transport.pid, "SIGKILL");
      // The orphaned worker sees the disconnect and leaves on its own.
      await waitFor(() => strayWorkers().length === 0, 20_000, "mcp-worker processes to be gone");
    },
    TIMEOUT,
  );
});
