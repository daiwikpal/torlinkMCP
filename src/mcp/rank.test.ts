import { describe, expect, it } from "vitest";
import type { TorrentResult } from "../sources/types";
import { rankReleases, type MediaRequest } from "./rank";

const GB = 1e9;
let n = 0;
function row(name: string, gb: number, seeders = 50, extra: Partial<TorrentResult> = {}): TorrentResult {
  const infoHash = String(++n).padStart(40, "0");
  return { infoHash, name, sizeBytes: gb * GB, seeders, leechers: 0, source: "yts", magnet: `magnet:?xt=urn:btih:${infoHash}`, healthKnown: true, ...extra };
}
const film = (over: Partial<MediaRequest> = {}): MediaRequest => ({ title: "Heat", type: "movie", year: 1995, ...over });
const episode = (over: Partial<MediaRequest> = {}): MediaRequest => ({ title: "The Wire", type: "show", season: 1, episode: 2, ...over });
const anime = (over: Partial<MediaRequest> = {}): MediaRequest => ({ title: "Frieren", type: "anime", episode: 5, ...over });
const chosen = (request: MediaRequest, rows: TorrentResult[]) => rankReleases(request, rows).recommended?.result;

describe("size against quality", () => {
  const rip = row("Heat 1995 1080p WEBRip", 1.9);
  const dl = row("Heat 1995 1080p WEB-DL", 2.1);
  const big = row("Heat 1995 1080p WEB-DL BIG", 8);

  it("takes a slightly larger file for better quality, never a huge one", () => {
    const r = rankReleases(film(), [big, rip, dl]);
    expect(r.recommended?.result).toBe(dl);
    expect(r).toMatchObject({ nextStep: "download", reasons: [] });
    expect(chosen(film(), [big, rip])).toBe(rip);
  });

  it("measures every step against the smallest, so upgrades cannot creep", () => {
    const a = row("Heat 1995 1080p HDTV", 2);
    const b = row("Heat 1995 1080p WEBRip", 2.4);
    const c = row("Heat 1995 1080p BluRay", 2.9);
    expect(chosen(film(), [a, b, c])).toBe(b);
    expect(chosen(film(), [a, row("Heat 1995 1080p Remux", 2.9)])?.name).toContain("Remux");
  });

  it("breaks a tie by seeders", () => {
    const few = row("Heat 1995 1080p WEB-DL", 2, 10);
    const many = row("Heat 1995 1080p WEB-DL", 2, 90);
    expect(chosen(film(), [few, many])).toBe(many);
  });
});

describe("what is turned down", () => {
  it.each([
    ["a sequel", "Heat Part Two 1995 1080p", 2, 50, "different title"],
    ["another year", "Heat 1986 1080p", 2, 50, "1986"],
    ["a cinema recording", "Heat 1995 1080p TS", 2, 50, "cinema"],
    ["a 3D version", "Heat (1995) [1080p 3D bluray]", 2, 50, "3D"],
    ["a dead torrent", "Heat 1995 1080p", 2, 0, "no seeders"],
    ["a file too small to be real", "Heat 1995 1080p x264", 0.9, 50, "too small"],
    ["a series of the same name", "Heat S01E02 1080p", 2, 50, "series"],
  ])("%s", (_what, name, gb, seeders, why) => {
    const r = rankReleases(film(), [row(name, gb, seeders)]);
    expect(r.recommended).toBeUndefined();
    expect(r.nextStep).toBe("ask_user");
    expect(r.nearMatches[0]?.why).toContain(why);
  });

  it("allows x265 its smaller size", () => {
    expect(chosen(film(), [row("Heat 1995 1080p x265", 0.9)])).toBeDefined();
  });

  it("honors a maximum resolution, and takes a lower one as intended", () => {
    const rows = [row("Heat 1995 1080p", 2), row("Heat 1995 720p", 1)];
    expect(rankReleases(film({ maxResolution: 720 }), rows)).toMatchObject({ nextStep: "download", recommended: { result: rows[1] } });
  });

  it("goes to 2160p only when asked", () => {
    const rows = [row("Heat 1995 1080p", 2), row("Heat 1995 2160p", 12)];
    expect(chosen(film(), rows)).toBe(rows[0]);
    expect(chosen(film({ maxResolution: 2160 }), rows)).toBe(rows[1]);
    expect(rankReleases(film(), [rows[1]!]).nextStep).toBe("ask_user");
  });
});

describe("titles", () => {
  it.each([
    ["WALL-E", "Wall E 2008 1080p"],
    ["Amélie", "Amelie 2001 1080p"],
    ["Ocean's Eleven", "Oceans.Eleven.2001.1080p"],
    ["Dune: Part Two", "Dune Part 2 2024 1080p"],
    ["Fast & Furious", "Fast and Furious 2009 1080p"],
    ["Wonder Woman 1984", "Wonder Woman 1984 1080p"],
  ])("%s matches %s", (title, name) => {
    expect(chosen({ title, type: "movie" }, [row(name, 2)])).toBeDefined();
  });

  it("takes Part One for the bare title only when the year agrees", () => {
    const rows = [row("Dune Part One 2021 1080p", 2)];
    expect(chosen({ title: "Dune", type: "movie", year: 2021 }, rows)).toBeDefined();
    expect(chosen({ title: "Dune", type: "movie" }, rows)).toBeUndefined();
  });
});

describe("when to ask", () => {
  it("asks which remake, and offers one of each", () => {
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => row("Dune 2021 1080p", 2 + i / 10)),
      row("Dune 1984 1080p", 9),
    ];
    const r = rankReleases({ title: "Dune", type: "movie" }, rows);
    expect(r.nextStep).toBe("ask_user");
    expect(r.reasons[0]).toContain("1984, 2021");
    expect([r.recommended, ...r.alternatives].map((x) => x?.release.year)).toContain(1984);
    expect(r.alternatives).toHaveLength(4);
  });

  it.each([
    ["few seeders", [row("Heat 1995 1080p", 2, 3)], "3 seeders"],
    ["a lower resolution", [row("Heat 1995 720p", 1)], "720p"],
    ["no resolution", [row("Heat 1995 BluRay", 2)], "resolution is unknown"],
    ["no size", [row("Heat 1995 1080p", 0)], "size is unknown"],
    ["a dub", [row("Heat 1995 1080p Hindi", 2)], "Hindi"],
    ["no year to confirm", [row("Heat 1080p", 2)], "does not say"],
  ])("%s", (_what, rows, reason) => {
    const r = rankReleases(film(), rows);
    expect(r.nextStep).toBe("ask_user");
    expect(r.reasons.join()).toContain(reason);
  });

  it("prefers a healthy, English release over a smaller one that is neither", () => {
    const good = row("Heat 1995 1080p", 3);
    expect(chosen(film(), [row("Heat 1995 1080p", 2, 2), row("Heat 1995 1080p Hindi", 1.5), good])).toBe(good);
  });

  it("says so when there is nothing at all", () => {
    expect(rankReleases(film(), [])).toMatchObject({ nextStep: "ask_user", nearMatches: [], reasons: ["no source had any results"] });
  });
});

describe("episodes and packs", () => {
  it("picks the episode asked for, with a pack only as an alternative", () => {
    const single = row("The Wire S01E02 1080p", 2);
    const pack = row("The Wire S01 1080p", 1.5);
    const r = rankReleases(episode(), [pack, row("The Wire S01E03 1080p", 1), row("The Wire S02E02 1080p", 1), single]);
    expect(r).toMatchObject({ nextStep: "download", recommended: { result: single } });
    expect(r.alternatives.map((a) => a.result)).toEqual([pack]);
  });

  it("asks when only a pack has it", () => {
    const r = rankReleases(episode(), [row("The Wire S01 1080p", 20)]);
    expect(r.nextStep).toBe("ask_user");
    expect(r.reasons.join()).toContain("pack");
  });

  it("wants a pack for a season, not one of its episodes", () => {
    const pack = row("The Wire S01 1080p", 20);
    const r = rankReleases(episode({ episode: undefined }), [row("The Wire S01E02 1080p", 1), pack, row("The Wire S01-S05 1080p", 90)]);
    expect(r).toMatchObject({ nextStep: "download", recommended: { result: pack } });
  });

  it("asks when no season or episode was given", () => {
    expect(rankReleases({ title: "The Wire", type: "show" }, [row("The Wire S01 1080p", 20)]).nextStep).toBe("ask_user");
  });

  it("does not take one mislabeled episode for a whole season", () => {
    const pack = row("The Wire S01 1080p x265", 7);
    expect(chosen(episode({ episode: undefined }), [row("The Wire S01 1080p x265", 0.5), pack])).toBe(pack);
  });

  it("holds a pack to the floor for each episode", () => {
    const r = rankReleases(anime({ episode: undefined, season: 1 }), [row("Frieren (01-28) 1080p", 2)]);
    expect(r.nearMatches[0]?.why).toContain("too small");
  });
});

describe("anime", () => {
  it("downloads from a source with no swarm counts without asking", () => {
    const r = rankReleases(anime(), [row("Frieren - 05 [1080p]", 1.4, 0, { healthKnown: false, source: "subsplease" })]);
    expect(r).toMatchObject({ nextStep: "download", recommended: { healthKnown: false } });
  });

  it("asks when absolute numbering meets a later season", () => {
    expect(rankReleases(anime({ season: 2 }), [row("Frieren - 05 [1080p]", 1.4)]).reasons.join()).toContain("numbering");
    expect(rankReleases(anime(), [row("Frieren S2 - 05 [1080p]", 1.4)]).reasons.join()).toContain("numbering");
    expect(rankReleases(anime({ season: 1 }), [row("Frieren - 05 [1080p]", 1.4)]).nextStep).toBe("download");
  });

  it("leaves a Chinese-subtitled release for when nothing else fits", () => {
    const group = row("[组] 葬送 / Frieren [05][WebRip][1080p][简繁日内封]", 0.5);
    const plain = row("[G] Frieren - 05 [1080p]", 1.4);
    expect(chosen(anime(), [group, plain])).toBe(plain);
    expect(rankReleases(anime(), [group]).reasons.join()).toContain("Chinese");
  });

  it("matches either name of a release", () => {
    expect(chosen(anime(), [row("[G] Sousou no Frieren | Frieren - S01E05 [1080p]", 1.4)])).toBeDefined();
  });
});
