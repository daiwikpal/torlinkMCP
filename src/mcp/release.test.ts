import { describe, expect, it } from "vitest";
import { parseRelease } from "./release";

describe("parseRelease, films", () => {
  it.each([
    ["Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1.H.264-GRP.mkv", { title: "Dune Part Two", year: 2024, resolution: 1080, source: "WEB-DL", codec: "x264" }],
    ["Dune (2021) [1080p web]", { title: "Dune", year: 2021, resolution: 1080, source: "WEB" }],
    ["Blade Runner 2049 2017 2160p UHD BluRay x265", { title: "Blade Runner 2049", year: 2017, resolution: 2160, source: "BluRay", codec: "x265" }],
    ["1917.2019.720p.BluRay.x264", { title: "1917", year: 2019, resolution: 720 }],
    ["2012 (2009) 1080p BDRip AV1", { title: "2012", year: 2009, codec: "AV1", source: "BluRay" }],
    ["Charlottes.Web.2006.1080p.WEBRip", { title: "Charlottes Web", year: 2006, source: "WEBRip", cam: false }],
    ["Cam 2018 1080p WEB h264", { title: "Cam", year: 2018, cam: false }],
    ["Open Season 2 2008 1080p BluRay", { title: "Open Season 2", year: 2008, pack: false }],
    ["[REC] 2007 1080p BluRay", { title: "REC", year: 2007 }],
    ["www.Example.org - Heat.1995.REMUX.1080p", { title: "Heat", year: 1995, source: "Remux" }],
  ])("%s", (name, expected) => {
    expect(parseRelease(name, "movie")).toMatchObject(expected);
  });

  it("leaves what the name does not say undefined", () => {
    const r = parseRelease("Blade Runner 2049", "movie");
    expect(r.title).toBe("Blade Runner 2049");
    expect([r.year, r.resolution, r.source, r.codec, r.season, r.episode]).toEqual(Array(6).fill(undefined));
  });

  it.each(["X 2024 HDCAM x264", "X 2024 1080p TS", "X.2024.TELESYNC", "X 2024 CAM", "X 2024 DVDScr", "X.2024.HDTS.720p"])(
    "flags %s as a cinema recording",
    (name) => expect(parseRelease(name, "movie").cam).toBe(true),
  );

  it("does not take a .ts file for a telesync", () => {
    expect(parseRelease("X 2024 1080p BluRay.ts", "movie").cam).toBe(false);
  });
});

describe("parseRelease, series", () => {
  it.each([
    ["Severance.S01E02.1080p.WEB.H264-GRP", { title: "Severance", season: 1, episode: 2, pack: false }],
    ["Shogun 2024 S01E02 720p", { title: "Shogun", year: 2024, season: 1, episode: 2 }],
    ["The Wire 1x02 HDTV", { title: "The Wire", season: 1, episode: 2, source: "HDTV" }],
    ["The Wire Season 1 Complete 1080p", { title: "The Wire", season: 1, pack: true }],
    ["The Wire S01 1080p BluRay x265", { title: "The Wire", season: 1, pack: true, codec: "x265" }],
    ["The Wire S01-S05 720p", { title: "The Wire", season: 1, seasonEnd: 5, pack: true }],
    ["The Wire S01E01-E03 1080p", { season: 1, episode: 1, episodeEnd: 3, pack: true }],
    ["The Wire S01E02 - 1080p", { season: 1, episode: 2, pack: false }],
    ["The Wire Season 1 Episode 2 720p", { season: 1, episode: 2, pack: false }],
  ])("%s", (name, expected) => {
    expect(parseRelease(name, "show")).toMatchObject(expected);
  });

  it.each([
    ["[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv", { title: "Sousou no Frieren", episode: 5, resolution: 1080, pack: false }],
    ["Sousou no Frieren - 05 [1080p]", { title: "Sousou no Frieren", episode: 5 }],
    ["[G] Spy x Family S2 - 05v2 [1080p]", { title: "Spy x Family", season: 2, episode: 5, pack: false }],
    ["[G] Overlord 2nd Season - 03 [720p]", { title: "Overlord", season: 2, episode: 3 }],
    ["[G] Overlord Season 2 - 03 [720p]", { title: "Overlord", season: 2, episode: 3, pack: false }],
    ["[G] Frieren (01-28) [BD 1080p HEVC]", { title: "Frieren", episode: 1, episodeEnd: 28, pack: true, source: "BluRay" }],
    ["[G] One Piece - 1085 [1080p]", { title: "One Piece", episode: 1085 }],
    ["[G] Bocchi the Rock! [Batch] [1080p]", { title: "Bocchi the Rock!", pack: true }],
  ])("%s", (name, expected) => {
    const r = parseRelease(name, "anime");
    expect(r).toMatchObject(expected);
  });

  it("reads both names of a dual-titled release", () => {
    expect(parseRelease("[G] Sousou no Frieren | Frieren - S01E05 [1080p]", "anime").aliases).toContain("Frieren");
    expect(parseRelease("[G] Sousou no Frieren (Frieren) - S01E05 [1080p]", "anime").aliases).toContain("Frieren");
  });
});

describe("parseRelease, languages", () => {
  it("reads audio tags and ignores subtitle ones", () => {
    expect(parseRelease("X 2024 1080p Hindi Dubbed", "movie")).toMatchObject({ languages: ["Hindi"], dubbed: true });
    expect(parseRelease("X 2024 1080p French Subs", "movie").languages).toEqual([]);
    expect(parseRelease("X - 05 [1080p][Multi-Subs]", "anime").dualAudio).toBe(false);
    expect(parseRelease("X - 05 [1080p][Dual Audio]", "anime").dualAudio).toBe(true);
  });

  it("does not read a language out of the title", () => {
    expect(parseRelease("The French Dispatch 2021 1080p", "movie").languages).toEqual([]);
  });
});
