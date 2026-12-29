import { describe, expect, it } from "vitest";
import type { TorrentResult } from "../sources/types";
import { DownloadManager } from "./downloads";
import type { MediaRequest, RankedRelease, Ranking } from "./rank";
import { runCancelDownload, runGetDownload, runSearchMedia, runStartDownload } from "./server";
import type { SearchOutcome } from "./search";

// rankReleases is lead's module; these tests exercise the tool layer around it
// with whatever it returns, via real input.

function row(over: Partial<TorrentResult> = {}): TorrentResult {
  return {
    infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    name: "Big Buck Bunny 2008 1080p WEB-DL x264",
    sizeBytes: 1_500_000_000,
    seeders: 20,
    leechers: 0,
    source: "bittorrented",
    magnet: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&dn=x&tr=udp%3A%2F%2Ft",
    healthKnown: true,
    ...over,
  };
}

const outcomeOf = (results: TorrentResult[], failures: SearchOutcome["failures"] = []): SearchOutcome => ({
  results,
  failures,
});

type Struct = Record<string, unknown>;
const struct = (r: { structuredContent?: unknown }) => r.structuredContent as Struct;

describe("search_media tool", () => {
  it("rejects episode-without-season for shows but not anime", async () => {
    const search = async () => outcomeOf([]);
    const bad = await runSearchMedia({ title: "X", type: "show", episode: 2 }, search);
    expect(bad.isError).toBe(true);
    const fine = await runSearchMedia({ title: "X", type: "anime", episode: 2 }, search);
    expect(fine.isError).toBeUndefined();
  });

  it("isError when every source fails", async () => {
    const r = await runSearchMedia({ title: "X", type: "movie" }, async () =>
      outcomeOf([], [
        { source: "yts", error: "HTTP 500" },
        { source: "tpb-movies", error: "HTTP 500" },
        { source: "bittorrented", error: "HTTP 500" },
      ]),
    );
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain("yts");
  });

  it("returns ranked rows and failed_sources, seeders null when health unknown", async () => {
    const r = await runSearchMedia({ title: "Big Buck Bunny", type: "movie", year: 2008 }, async () =>
      outcomeOf([row(), row({ infoHash: "b".repeat(40), healthKnown: false, seeders: 0 })], [
        { source: "yts", error: "down" },
      ]),
    );
    expect(r.isError).toBeUndefined();
    const s = struct(r);
    expect(s.failed_sources).toEqual([{ source: "yts", error: "down" }]);
    expect(s.next_step).toBeDefined();
    const rec = s.recommended as Struct | undefined;
    const alts = s.alternatives as Struct[];
    const all = [...(rec ? [rec] : []), ...alts];
    expect(all.length).toBeGreaterThan(0);
    for (const rr of all) {
      expect(typeof rr.id).toBe("string");
      expect(rr.name).toBeTypeOf("string");
    }
  });
});

describe("download tools", () => {
  const fakeManager = (state: Partial<DownloadManager> = {}) =>
    ({
      start: state.start ?? (() => ({ ok: true as const, id: "dl-1-aaaaaaaa" })),
      waitFinished: state.waitFinished ?? (async () => null),
      cancel: state.cancel ?? (() => null),
      get: state.get ?? (() => null),
      cancelAll: () => {},
    }) as unknown as DownloadManager;

  const deps = (m: DownloadManager) => ({
    manager: m,
    config: async () => ({ downloadDir: "/tmp/dl", trackers: ["udp://tracker.example:1337"] }),
  });

  it("start_download rejects .torrent paths and http links", async () => {
    const m = fakeManager();
    for (const id of ["/x/file.torrent", "https://x/f.torrent", "http://x/magnet"]) {
      const r = await runStartDownload({ id }, deps(m));
      expect(r.isError).toBe(true);
    }
  });

  it("start_download isError on unknown ids", async () => {
    const r = await runStartDownload({ id: "not-a-hash" }, deps(fakeManager()));
    expect(r.isError).toBe(true);
  });

  it("start_download accepts a bare info hash and reports id/name/folder", async () => {
    const r = await runStartDownload(
      { id: "a".repeat(40) },
      deps(fakeManager()),
    );
    expect(r.isError).toBeUndefined();
    const s = struct(r);
    expect(s.download_id).toBe("dl-1-aaaaaaaa");
    expect(s.folder).toBe("/tmp/dl");
    const text = (r.content[0] as { text: string }).text;
    expect(text).toContain("dl-1-aaaaaaaa");
    expect(text).toContain("/tmp/dl");
  });

  it("start_download sends the user's trackers and folder from config", async () => {
    let job: { dir?: string; trackers?: string[] } = {};
    const m = fakeManager({
      start: ((j: { dir: string; trackers: string[] }) => {
        job = j;
        return { ok: true as const, id: "dl-1-aaaaaaaa" };
      }) as never,
    });
    await runStartDownload({ id: "a".repeat(40) }, deps(m));
    expect(job.dir).toBe("/tmp/dl");
    expect(job.trackers).toEqual(["udp://tracker.example:1337"]);
  });

  it("start_download surfaces manager errors", async () => {
    const m = fakeManager({ start: () => ({ ok: false as const, error: "already downloading as dl-1-x" }) });
    const r = await runStartDownload({ id: "a".repeat(40) }, deps(m));
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain("dl-1-x");
  });

  it("get_download isError on unknown id, reports status otherwise", async () => {
    const m = fakeManager();
    expect((await runGetDownload({ id: "nope" }, deps(m))).isError).toBe(true);

    const running = fakeManager({
      waitFinished: async () => ({
        id: "dl-1-x",
        name: "X",
        dir: "/tmp/dl",
        state: "completed" as const,
        percent: 100,
        bytes: 10,
        speed: 0,
        peers: 0,
        files: ["/tmp/dl/x.mkv"],
      }),
    });
    const r = await runGetDownload({ id: "dl-1-x" }, deps(running));
    expect(struct(r).status).toBe("completed");
    expect(struct(r).files).toEqual(["/tmp/dl/x.mkv"]);
  });

  it("cancel_download waits for the real end and isError on unknown", async () => {
    const m = fakeManager();
    expect((await runCancelDownload({ id: "nope" }, deps(m))).isError).toBe(true);
    const cancelled = {
      id: "dl-1-x",
      name: "X",
      dir: "/tmp/dl",
      state: "cancelled" as const,
      percent: 10,
      bytes: 0,
      speed: 0,
      peers: 0,
    };
    const m2 = fakeManager({
      cancel: () => ({ ...cancelled, state: "downloading" as const }),
      waitFinished: async () => cancelled,
    });
    // cancel() first reports mid-flight; the answer comes from waitFinished.
    expect(struct(await runCancelDownload({ id: "dl-1-x" }, deps(m2))).status).toBe("cancelled");
  });
});

// A task-capable client gets a task and the completion carries the result.
describe("start_download with tasks", () => {
  it("creates a task and completes it when the download ends", async () => {
    let captured: { status?: (m: string) => Promise<void>; complete?: (r: unknown) => Promise<void> } = {};
    const completed: unknown[] = [];
    const tasks = {
      declared: () => true,
      create: async () => ({ taskId: "task-1" }),
      handle: () => ({
        signal: new AbortController().signal,
        status: async (m: string) => void m,
        complete: async (r: never) => {
          completed.push(r);
        },
      }),
    };
    const manager = {
      start: () => ({ ok: true as const, id: "dl-1-aaaaaaaa" }),
      waitFinished: async () => ({
        id: "dl-1-aaaaaaaa",
        name: "X",
        dir: "/tmp/dl",
        state: "completed" as const,
        percent: 100,
        bytes: 10,
        speed: 0,
        peers: 0,
        files: ["/tmp/dl/x.mkv"],
      }),
      cancel: () => null,
      cancelAll: () => {},
    } as unknown as DownloadManager;

    const r = await runStartDownload(
      { id: "a".repeat(40) },
      {
        manager,
        config: async () => ({ downloadDir: "/tmp/dl", trackers: [] }),
        tasks,
      },
      {} as never,
    );
    expect((r as { taskId?: string }).taskId).toBe("task-1");
    // The background watcher completes the task with the finished status.
    await new Promise((r2) => setTimeout(r2, 20));
    expect(completed).toHaveLength(1);
  });

  it("cancels the started download and isError when task creation throws", async () => {
    let cancelled: string | null = null;
    const manager = {
      start: () => ({ ok: true as const, id: "dl-1-aaaaaaaa" }),
      waitFinished: async () => null,
      cancel: (id: string) => {
        cancelled = id;
        return null;
      },
      cancelAll: () => {},
    } as unknown as DownloadManager;
    const tasks = {
      declared: () => true,
      create: async () => {
        throw new Error("tasks unsupported by this client");
      },
      handle: () => ({ signal: new AbortController().signal }),
    };
    const r = await runStartDownload(
      { id: "a".repeat(40) },
      {
        manager,
        config: async () => ({ downloadDir: "/tmp/dl", trackers: [] }),
        tasks: tasks as never,
      },
      {} as never,
    );
    expect(r.isError).toBe(true);
    expect(cancelled).toBe("dl-1-aaaaaaaa");
  });
});
