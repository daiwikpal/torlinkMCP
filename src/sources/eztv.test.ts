import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFetch = vi.fn();

vi.mock("../util/net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../util/net")>();
  return { ...actual, fetchResilient: mockFetch };
});

const mockIds = vi.fn<(show: string) => Promise<string[]>>();
vi.mock("./tvmaze", () => ({ imdbIdsFor: mockIds }));

const ok = (torrents: unknown[]): Response =>
  ({ ok: true, status: 200, json: async () => ({ torrents }) }) as unknown as Response;

function row(title: string, hash: string, extra: Record<string, unknown> = {}) {
  return {
    title,
    hash,
    magnet_url: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(title)}`,
    imdb_id: "111",
    seeds: 10,
    peers: 1,
    size_bytes: "1000",
    date_released_unix: 1_700_000_000,
    ...extra,
  };
}

// Every request the source makes goes through this, keyed on what the API
// actually reads: the page number and the imdb_id.
function respond(reply: (page: number, imdbId: string | null) => unknown[] | number): void {
  mockFetch.mockImplementation(async (url: string) => {
    const params = new URL(String(url)).searchParams;
    const out = reply(Number(params.get("page")), params.get("imdb_id"));
    // A number stands for an HTTP status the source has to deal with itself.
    if (typeof out === "number") return { ok: false, status: out } as unknown as Response;
    return ok(out);
  });
}

const urls = (): string[] => mockFetch.mock.calls.map((c) => String(c[0]));

// The recent-feed index is shared across queries, so each test starts from a
// fresh module rather than a leftover one.
async function freshEztv(): Promise<typeof import("./eztv").eztv> {
  vi.resetModules();
  return (await import("./eztv")).eztv;
}

const JUDY = row("Judy Justice S04E79 1080p WEB h264", "a".repeat(40));
const JUDY_OLD = row("Judy Justice S01E01 720p WEB h264", "b".repeat(40));

beforeEach(() => {
  mockFetch.mockReset();
  mockIds.mockReset().mockResolvedValue([]);
});

describe("eztv search, when TVMaze has no id", () => {
  it("answers an empty query without asking for anything (no browse path)", async () => {
    respond(() => [JUDY]);
    const eztv = await freshEztv();

    expect(await eztv.search("")).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("finds the show in the recent feed, then asks for its whole catalogue", async () => {
    // The feed only reaches back a couple of days; S01E01 is only ever going to
    // come back from the imdb_id query.
    respond((page, imdbId) => {
      if (imdbId === "111") return [JUDY, JUDY_OLD];
      return page === 1 ? [JUDY] : [];
    });
    const eztv = await freshEztv();

    const res = await eztv.search("judy justice");

    expect(urls().some((u) => u.includes("imdb_id=111"))).toBe(true);
    expect(res.map((r) => r.infoHash).sort()).toEqual(["a".repeat(40), "b".repeat(40)]);
    expect(res.map((r) => r.name)).toContain("Judy Justice S01E01 720p WEB h264");
  });

  it("never asks for a catalogue when nothing in the feed matches", async () => {
    respond(() => [JUDY]);
    const eztv = await freshEztv();

    await expect(eztv.search("south park")).resolves.toEqual([]);
    expect(urls().every((u) => !u.includes("imdb_id"))).toBe(true);
  });

  it("narrows rather than fails when a deeper page is unavailable", async () => {
    respond((page, imdbId) => {
      if (imdbId === "111") return [JUDY, JUDY_OLD];
      if (page === 1) return [JUDY];
      if (page === 4) return 503;
      return [];
    });
    const eztv = await freshEztv();

    const res = await eztv.search("judy justice");

    expect(res.length).toBeGreaterThan(0);
  });

  it("still surfaces the error when the first page is unavailable", async () => {
    respond((page) => (page === 1 ? 503 : []));
    const eztv = await freshEztv();

    await expect(eztv.search("judy justice")).rejects.toThrow(/503/);
  });

  it("reuses the recent feed across queries instead of refetching it", async () => {
    respond((page, imdbId) => {
      if (imdbId === "111") return [JUDY, JUDY_OLD];
      return page === 1 ? [JUDY] : [];
    });
    const eztv = await freshEztv();

    await eztv.search("judy justice");
    const afterFirst = mockFetch.mock.calls.length;
    await eztv.search("judy justice 1080p");

    // Only the catalogue request, never the ten index pages again.
    expect(mockFetch.mock.calls.length - afterFirst).toBe(1);
  });
});

describe("eztv search by TVMaze's id", () => {
  const E2 = row("Severance S01E02 1080p WEB", "c".repeat(40));
  const E3 = row("Severance S01E03 1080p WEB", "d".repeat(40));
  const PACK = row("Severance S01 1080p BluRay", "e".repeat(40));
  const S2E2 = row("Severance S02E02 1080p WEB", "f".repeat(40));
  const names = (res: { name: string }[]) => res.map((r) => r.name).sort();

  beforeEach(() => {
    mockIds.mockResolvedValue(["11280740"]);
  });

  it("looks the show up without its episode, and never reads the feed", async () => {
    respond(() => [E2, E3, PACK, S2E2]);
    const eztv = await freshEztv();

    const res = await eztv.search("Severance S01E02");

    expect(mockIds.mock.calls[0]![0]).toBe("Severance");
    expect(names(res)).toEqual([PACK.title, E2.title].sort());
    expect(urls()).toHaveLength(1);
    expect(urls()[0]).toContain("imdb_id=11280740");
  });

  it("keeps a whole season, or the whole show", async () => {
    respond(() => [E2, E3, PACK, S2E2]);
    const eztv = await freshEztv();

    expect(await eztv.search("Severance S01")).toHaveLength(3);
    expect(await eztv.search("Severance")).toHaveLength(4);
  });

  it("reads the later pages of a long catalogue, and survives losing one", async () => {
    mockFetch.mockImplementation(async (url: string) => {
      const page = new URL(url).searchParams.get("page");
      if (page === "2") return { ok: false, status: 503 };
      return { ok: true, status: 200, json: async () => ({ torrents_count: 250, torrents: page === "3" ? [E2] : [S2E2] }) };
    });
    const eztv = await freshEztv();

    expect(names(await eztv.search("Severance S01E02"))).toEqual([E2.title]);
    expect(urls()).toHaveLength(3);
  });

  it("reports EZTV being unreachable rather than no results", async () => {
    respond(() => 403);
    const eztv = await freshEztv();
    await expect(eztv.search("Severance S01E02")).rejects.toThrow(/403/);
  });

  it("falls back to the feed when EZTV has nothing under that id", async () => {
    respond((page, imdbId) => (imdbId === null && page === 1 ? [E2] : []));
    const eztv = await freshEztv();
    expect(names(await eztv.search("Severance S01E02"))).toEqual([E2.title]);
  });
});
