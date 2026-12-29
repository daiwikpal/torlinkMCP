import { describe, it, expect } from "vitest";
import { defaultOrder } from "./order";
import type { SourceId, TorrentResult } from "./types";

function r(p: Partial<TorrentResult> & { infoHash: string }): TorrentResult {
  return {
    name: p.name ?? p.infoHash,
    sizeBytes: p.sizeBytes ?? 0,
    seeders: p.seeders ?? 0,
    leechers: p.leechers ?? 0,
    source: (p.source ?? "yts") as SourceId,
    magnet: p.magnet ?? `magnet:?xt=urn:btih:${p.infoHash}`,
    ...p,
  };
}

const ids = (list: TorrentResult[]): string[] => list.map((x) => x.infoHash);

describe("defaultOrder", () => {
  it("orders by seeders, then newest first", () => {
    const ordered = defaultOrder([
      r({ infoHash: "few", seeders: 2, added: 300 }),
      r({ infoHash: "older", seeders: 8, added: 100 }),
      r({ infoHash: "newer", seeders: 8, added: 200 }),
      r({ infoHash: "undated", seeders: 8 }),
    ]);
    expect(ids(ordered)).toEqual(["newer", "older", "undated", "few"]);
  });

  it("puts a missing added last among equal seeders", () => {
    const ordered = defaultOrder([
      r({ infoHash: "undated", seeders: 5 }),
      r({ infoHash: "dated", seeders: 5, added: 1 }),
    ]);
    expect(ids(ordered)).toEqual(["dated", "undated"]);
  });
});
