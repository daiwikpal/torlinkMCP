import { afterEach, describe, expect, it } from "vitest";
import { setCustomSources } from "../sources/registry";
import { HttpError } from "../util/net";
import type { Source, TorrentResult } from "../sources/types";
import { searchJobs, searchSources } from "./search";

function source(id: string, results: TorrentResult[] | Error, delayMs = 0, reportsHealth = true): Source {
  return {
    id,
    label: id,
    homepage: "",
    reportsHealth,
    search: async () => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (results instanceof Error) throw results;
      return results;
    },
  };
}

function row(infoHash: string, over: Partial<TorrentResult> = {}): TorrentResult {
  return {
    infoHash,
    name: `release ${infoHash}`,
    sizeBytes: 1_000_000,
    seeders: 5,
    leechers: 0,
    source: "test",
    magnet: `magnet:?xt=urn:btih:${infoHash}`,
    ...over,
  };
}

afterEach(() => setCustomSources([]));

describe("searchSources", () => {
  it("collects rows and stamps healthKnown from the source", async () => {
    const out = await searchSources([
      { source: source("a", [row("aa")]), query: "q" },
      { source: source("b", [row("bb", { seeders: 0 })], 0, false), query: "q" },
    ]);
    expect(out.failures).toEqual([]);
    expect(out.results.map((r) => r.healthKnown)).toContain(true);
    expect(out.results.find((r) => r.infoHash === "bb")?.healthKnown).toBe(false);
  });

  it("reports one failing source and keeps the other's rows", async () => {
    const out = await searchSources([
      { source: source("ok", [row("aa")]), query: "q" },
      { source: source("down", new HttpError(503)), query: "q" },
    ]);
    expect(out.results).toHaveLength(1);
    expect(out.failures).toEqual([{ source: "down", error: "HTTP 503" }]);
  });

  it("reduces an error message to a safe reason (an indexer URL can hold a key)", async () => {
    const out = await searchSources([
      { source: source("mine", new Error("fetch failed https://mine.example/search?key=SECRET")), query: "q" },
    ]);
    expect(out.failures).toEqual([{ source: "mine", error: "no response" }]);
  });

  it("times a slow source out and keeps partial results", async () => {
    const out = await searchSources(
      [
        { source: source("fast", [row("aa")]), query: "q" },
        { source: source("slow", [row("bb")], 1400), query: "q" },
      ],
      { timeoutMs: 50 },
    );
    expect(out.results.map((r) => r.infoHash)).toEqual(["aa"]);
    expect(out.failures).toEqual([{ source: "slow", error: "timed out after 0.05s" }]);
  });

  it("counts an empty answer after the deadline as a timeout", async () => {
    // The source resolves, but only once the deadline has aborted it.
    const late: Source = {
      id: "late",
      label: "late",
      homepage: "",
      reportsHealth: true,
      search: async (_q, opts) => {
        await new Promise((r) => setTimeout(r, 60));
        if (opts?.signal?.aborted) return [];
        return [row("bb")];
      },
    };
    const out = await searchSources([{ source: late, query: "q" }], { timeoutMs: 30 });
    expect(out.results).toEqual([]);
    expect(out.failures[0]?.error).toContain("timed out");
  });

  it("drops rows without a magnet or with a link key, and dedupes hashes", async () => {
    const out = await searchSources([
      {
        source: source("a", [
          row("aa"),
          row("aa", { seeders: 9 }),
          row("link:abc", { magnet: "", link: "https://x/f.torrent" }),
          row("cc", { magnet: "" }),
        ]),
        query: "q-dedupe",
      },
      {
        source: source("b", [row("aa", { seeders: 3 })]),
        query: "q-dedupe",
      },
    ]);
    expect(out.results).toHaveLength(1);
    expect(out.results[0]!.seeders).toBe(9);
  });
});

describe("searchJobs", () => {
  const ids = (jobs: { source: Source; query: string }[]) => jobs.map((j) => `${j.source.id}:${j.query}`);

  it("movie: yts gets the bare title, the rest the title and year", () => {
    expect(ids(searchJobs({ title: "Dune", type: "movie", year: 2021 }))).toEqual([
      "yts:Dune",
      "tpb-movies:Dune 2021",
      "bittorrented:Dune 2021",
    ]);
  });

  it("show: builds S01E02, S01, or the bare title", () => {
    expect(ids(searchJobs({ title: "Severance", type: "show", season: 1, episode: 2 }))).toEqual([
      "tpb-tv:Severance S01E02",
      "eztv:Severance S01E02",
      "bittorrented:Severance S01E02",
    ]);
    expect(ids(searchJobs({ title: "Severance", type: "show", season: 2 }))[0]).toBe("tpb-tv:Severance S02");
    expect(ids(searchJobs({ title: "Severance", type: "show" }))[0]).toBe("tpb-tv:Severance");
  });

  it("anime: nyaa gets title plus padded episode, subsplease the title", () => {
    expect(ids(searchJobs({ title: "Frieren", type: "anime", episode: 5 }))).toEqual([
      "nyaa:Frieren 05",
      "subsplease:Frieren",
    ]);
  });

  it("anime with season and episode adds an S02E05-style nyaa job", () => {
    expect(ids(searchJobs({ title: "Frieren", type: "anime", season: 2, episode: 5 }))).toEqual([
      "nyaa:Frieren 05",
      "nyaa:Frieren S02E05",
      "subsplease:Frieren",
    ]);
  });

  it("appends the user's indexers for the matching tab, with the same specific query", () => {
    setCustomSources([
      { ...source("custom:mine", []), groups: ["Movies", "TV"], label: "mine" },
      { ...source("custom:other", []), groups: ["Games"], label: "other" },
    ]);
    expect(ids(searchJobs({ title: "Severance", type: "show", season: 1, episode: 2 }))).toContain(
      "custom:mine:Severance S01E02",
    );
    expect(ids(searchJobs({ title: "Severance", type: "show", season: 1, episode: 2 }))).not.toContain(
      "custom:other",
    );
    expect(ids(searchJobs({ title: "Dune", type: "movie", year: 2021 }))).toContain(
      "custom:mine:Dune 2021",
    );
    expect(ids(searchJobs({ title: "Frieren", type: "anime" }))).not.toContain("custom:mine");
  });

  it("anime custom sources get the nyaa-style query", () => {
    setCustomSources([{ ...source("custom:anidx", []), groups: ["Anime"], label: "anidx" }]);
    expect(ids(searchJobs({ title: "Frieren", type: "anime", episode: 5 }))).toContain(
      "custom:anidx:Frieren 05",
    );
    expect(ids(searchJobs({ title: "Frieren", type: "anime", season: 1, episode: 5 }))).toContain(
      "custom:anidx:Frieren 05",
    );
  });

  it("reports one failure per source label, and none when a sibling job succeeded", async () => {
    // Two jobs under the same label (nyaa's two anime queries): a success on
    // either means the source is not a failed source.
    const failedNyaa = { ...source("nyaa-a", new Error("down")), label: "nyaa" };
    const okNyaa = { ...source("nyaa-b", [row("aa")]), label: "nyaa" };
    const out = await searchSources([
      { source: failedNyaa, query: "Frieren 05" },
      { source: okNyaa, query: "Frieren S02E05" },
      { source: source("down", new Error("down")), query: "q" },
    ]);
    expect(out.results).toHaveLength(1);
    expect(out.failures).toEqual([{ source: "down", error: "no response" }]);
  });
});
