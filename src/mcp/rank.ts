import type { TorrentResult } from "../sources/types";
import { parseRelease, type Codec, type Release, type ReleaseSource, type Resolution } from "./release";

export type MediaType = "movie" | "show" | "anime";

export interface MediaRequest {
  title: string;
  type: MediaType;
  year?: number;
  season?: number;
  episode?: number;
  maxResolution?: Resolution;
}

export interface RankedRelease {
  result: TorrentResult;
  release: Release;
  healthKnown: boolean;
  why: string;
}

export interface Ranking {
  nextStep: "download" | "ask_user";
  reasons: string[];
  recommended?: RankedRelease;
  alternatives: RankedRelease[];
  // What was turned down and why, only when nothing was left to recommend.
  nearMatches: RankedRelease[];
}

const MB = 1e6;

// Starting points, not measured values.
export const RANKING = {
  preferredResolution: 1080 as Resolution,
  healthySeeders: 5,
  // A step up in quality is worth this much more than the smallest file.
  upgrades: [
    { ratio: 1.25, score: 1 },
    { ratio: 1.5, score: 3 },
  ],
  codecFactor: { x264: 1, x265: 0.65, AV1: 0.55 } satisfies Record<Codec, number>,
  // Below this, per film or episode in x264 terms, a file is not what it says.
  floor: {
    movie: { 1080: 1200 * MB, 720: 600 * MB },
    show: { 1080: 350 * MB, 720: 180 * MB },
    anime: { 1080: 200 * MB, 720: 100 * MB },
  } satisfies Record<MediaType, { 1080: number; 720: number }>,
  // A season that does not say how many episodes it has is taken to have at
  // least this many, or one mislabeled episode would pass for all of them.
  minSeasonEpisodes: 3,
  resolutionScore: { 480: 0, 720: 3, 1080: 6, 2160: 9 } satisfies Record<Resolution, number>,
  sourceScore: {
    HDTV: 0,
    DVDRip: 0,
    WEB: 1,
    WEBRip: 1,
    "WEB-DL": 2,
    BluRay: 2,
    Remux: 3,
  } satisfies Record<ReleaseSource, number>,
  maxAlternatives: 4,
} as const;

interface Candidate extends Omit<RankedRelease, "why"> {
  // Exactly what was asked for, rather than a pack that contains it.
  exact: boolean;
  // Season or absolute numbering, and the name does not say which.
  unclear: boolean;
  foreign: string | null;
}

const NUMBERS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  ii: "2", iii: "3", iv: "4", vi: "6", vii: "7", viii: "8", ix: "9",
};

// Case, accents, punctuation and spacing never tell two titles apart
// (WALL-E, Wall E), and neither does how a number is written (Part Two, Part 2).
function titleKey(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => (Object.hasOwn(NUMBERS, word) ? NUMBERS[word]! : word))
    .join("");
}

// The release as the request reads it, or null when it is another title.
function matchTitle(release: Release, request: MediaRequest): Release | null {
  const wanted = titleKey(request.title);
  const names = [release.title, ...release.aliases, [release.title, ...release.aliases].join(" ")].map(titleKey);
  if (names.includes(wanted)) return release;
  if (release.year === undefined) return null;
  // "Wonder Woman 1984" with no release date after it.
  if (titleKey(`${release.title} ${release.year}`) === wanted) return { ...release, year: undefined };
  // Dune (2021) is also listed as Dune: Part One. The year is what makes it safe.
  if (request.year === release.year && names.includes(`${wanted}part1`)) return release;
  return null;
}

interface Fit {
  exact: boolean;
  unclear: boolean;
}

function coversSeason(release: Release, season: number): boolean {
  if (release.season === undefined) return false;
  return season >= release.season && season <= (release.seasonEnd ?? release.season);
}

const code = (season: number | undefined, episode: number | undefined): string =>
  [season === undefined ? "" : `season ${season}`, episode === undefined ? "" : `episode ${episode}`]
    .filter(Boolean)
    .join(" ");

// Whether a release holds the season and episode asked for; a string says why not.
function fitNumbering(release: Release, request: MediaRequest): Fit | string {
  const { type, season, episode } = request;
  if (type === "movie") {
    return release.season === undefined && release.episode === undefined ? { exact: true, unclear: false } : "is a series, not a film";
  }
  if (season === undefined && episode === undefined) return { exact: true, unclear: false };

  let unclear = false;
  if (season !== undefined) {
    if (release.season !== undefined) {
      if (!coversSeason(release, season)) return `is ${code(release.season, release.episode)}`;
    } else if (type === "show") {
      if (!release.pack) return "does not name a season";
      unclear = true;
    } else {
      unclear = season > 1;
    }
  } else if (release.season !== undefined) {
    unclear = !coversSeason(release, 1);
  }

  if (episode === undefined) {
    if (!release.pack) return release.episode === undefined ? "does not say it is a whole season" : `is only episode ${release.episode}`;
    return { exact: release.seasonEnd === undefined && release.episodeEnd === undefined, unclear };
  }
  if (release.episode === undefined) return release.pack ? { exact: false, unclear } : "does not name an episode";
  if (release.episodeEnd !== undefined) {
    return episode >= release.episode && episode <= release.episodeEnd
      ? { exact: false, unclear }
      : `has episodes ${release.episode}-${release.episodeEnd}`;
  }
  return release.episode === episode ? { exact: true, unclear } : `is ${code(release.season, release.episode)}`;
}

function tooSmall(release: Release, sizeBytes: number, type: MediaType): boolean {
  if (sizeBytes <= 0 || release.resolution === undefined || release.resolution === 480) return false;
  const floor = RANKING.floor[type][release.resolution === 720 ? 720 : 1080];
  const episodes = release.episodeEnd !== undefined ? release.episodeEnd - release.episode! + 1 : release.pack ? RANKING.minSeasonEpisodes : 1;
  return sizeBytes / episodes / RANKING.codecFactor[release.codec ?? "x264"] < floor;
}

function foreignAudio(release: Release, type: MediaType): string | null {
  const others = release.languages.filter((l) => l !== "English" && !(type === "anime" && l === "Japanese"));
  if (release.languages.includes("English") && !release.dubbed) return null;
  if (others.length > 0) return `the release looks ${others.join("/")}`;
  if (release.dubbed) return "the release looks dubbed";
  // Anime in two languages carries the original; elsewhere it is often neither.
  return release.dualAudio && type !== "anime" ? "the release has several audio languages and does not name them" : null;
}

function judge(result: TorrentResult, request: MediaRequest): Candidate | { release: Release; rejected: string; titled: boolean } {
  const parsed = parseRelease(result.name, request.type);
  const release = matchTitle(parsed, request);
  if (!release) return { release: parsed, rejected: "a different title", titled: false };
  const reject = (rejected: string) => ({ release, rejected, titled: true });

  if (request.year !== undefined && release.year !== undefined && release.year !== request.year) {
    return reject(`is from ${release.year}`);
  }
  const fit = fitNumbering(release, request);
  if (typeof fit === "string") return reject(fit);
  const healthKnown = result.healthKnown !== false;
  if (healthKnown && result.seeders <= 0) return reject("has no seeders");
  if (release.cam) return reject("is a cinema recording");
  if (release.stereo3d) return reject("is in 3D");
  if (request.maxResolution && release.resolution && release.resolution > request.maxResolution) {
    return reject(`is ${release.resolution}p, above the maximum`);
  }
  if (tooSmall(release, result.sizeBytes, request.type)) return reject(`is too small to be real ${release.resolution}p`);
  return { result, release, healthKnown, ...fit, foreign: foreignAudio(release, request.type) };
}

function score({ release }: Candidate): number {
  return (
    (release.resolution ? RANKING.resolutionScore[release.resolution] : 0) +
    (release.source ? RANKING.sourceScore[release.source] : 0)
  );
}

// Lower is better: the resolution wanted, then each one below it, then a name
// that gives none, then anything larger than was wanted.
function tier({ release }: Candidate, preferred: Resolution): number {
  if (release.resolution === undefined) return 1e5;
  return release.resolution <= preferred ? preferred - release.resolution : 1e6;
}

const healthy = (c: Candidate): boolean => !c.healthKnown || c.result.seeders >= RANKING.healthySeeders;

const prefer = (pool: Candidate[], test: (c: Candidate) => boolean): Candidate[] => {
  const kept = pool.filter(test);
  return kept.length > 0 ? kept : pool;
};

// A size nobody gave sorts last; it cannot be called small.
const bySize = (a: Candidate, b: Candidate): number =>
  (a.result.sizeBytes || Infinity) - (b.result.sizeBytes || Infinity) || b.result.seeders - a.result.seeders || 0;

function order(pool: Candidate[], preferred: Resolution): Candidate[] {
  const rank = (c: Candidate): number[] => [
    Number(!c.exact), Number(c.unclear), Number(c.foreign !== null), tier(c, preferred), Number(!healthy(c)),
  ];
  return [...pool].sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    const i = x.findIndex((n, at) => n !== y[at]);
    return i === -1 ? bySize(a, b) : x[i]! - y[i]!;
  });
}

function pick(survivors: Candidate[], preferred: Resolution): RankedRelease {
  let pool = prefer(survivors, (c) => c.exact);
  pool = prefer(pool, (c) => !c.unclear);
  pool = prefer(pool, (c) => c.foreign === null);
  // Asked for a show and nothing more, packs and single episodes both fit;
  // their sizes only compare within one kind.
  pool = prefer(pool, (c) => c.release.pack);
  const best = Math.min(...pool.map((c) => tier(c, preferred)));
  pool = pool.filter((c) => tier(c, preferred) === best);
  pool = prefer(pool, healthy);

  const sized = pool.filter((c) => c.result.sizeBytes > 0).sort(bySize);
  const smallest = sized[0];
  const label = (c: Candidate): string => (c.release.resolution ? `${c.release.resolution}p` : "matching");
  if (!smallest) {
    const chosen = [...pool].sort((a, b) => score(b) - score(a) || b.result.seeders - a.result.seeders)[0]!;
    return { ...chosen, why: `best ${label(chosen)} release; its size is unknown` };
  }

  let chosen = smallest;
  for (const c of sized) {
    // Always against the smallest, so a chain of upgrades cannot creep up.
    const ratio = c.result.sizeBytes / smallest.result.sizeBytes;
    const gain = score(c) - score(chosen);
    if (RANKING.upgrades.some((u) => ratio <= u.ratio && gain >= u.score)) chosen = c;
  }
  const ratio = chosen.result.sizeBytes / smallest.result.sizeBytes;
  return {
    ...chosen,
    why:
      chosen === smallest
        ? `smallest good ${label(chosen)} release`
        : `better quality (${chosen.release.source ?? label(chosen)}) for ${ratio.toFixed(2)}x the smallest size`,
  };
}

function doubts(chosen: Candidate, request: MediaRequest, years: number[], preferred: Resolution): string[] {
  const { release, result, healthKnown } = chosen;
  const out: string[] = [];
  if (request.year === undefined && years.length > 1) out.push(`the title matches releases from ${years.join(", ")}`);
  if (request.type === "movie" && request.year !== undefined && release.year === undefined) {
    out.push(`the release does not say it is from ${request.year}`);
  }
  if (request.type !== "movie" && request.season === undefined && request.episode === undefined) {
    out.push("no season or episode was given");
  }
  if (!chosen.exact) {
    out.push(request.episode !== undefined ? "only a pack contains that episode" : "only a larger or partial pack matches that season");
  }
  if (chosen.unclear) out.push("the episode numbering is unclear: it may be absolute or belong to another season");
  if (release.resolution === undefined) out.push("the resolution is unknown");
  else if (release.resolution !== preferred) out.push(`no good ${preferred}p release; the best is ${release.resolution}p`);
  if (healthKnown && result.seeders < RANKING.healthySeeders) {
    out.push(`only ${result.seeders} seeder${result.seeders === 1 ? "" : "s"}`);
  }
  if (result.sizeBytes <= 0) out.push("the size is unknown");
  if (chosen.foreign) out.push(chosen.foreign);
  return out;
}

export function rankReleases(request: MediaRequest, results: TorrentResult[]): Ranking {
  const preferred = request.maxResolution ?? RANKING.preferredResolution;
  const survivors: Candidate[] = [];
  const rejected: (RankedRelease & { titled: boolean })[] = [];
  const years = new Set<number>();
  for (const result of results) {
    const verdict = judge(result, request);
    if ("rejected" in verdict) {
      const { release, rejected: why, titled } = verdict;
      rejected.push({ result, release, healthKnown: result.healthKnown !== false, why, titled });
    } else {
      survivors.push(verdict);
      if (verdict.release.year !== undefined) years.add(verdict.release.year);
    }
  }

  if (survivors.length === 0) {
    const near = rejected
      .sort((a, b) => Number(b.titled) - Number(a.titled) || b.result.seeders - a.result.seeders)
      .slice(0, RANKING.maxAlternatives)
      .map(({ titled: _titled, ...row }) => row);
    return {
      nextStep: "ask_user",
      reasons: [results.length === 0 ? "no source had any results" : "no result was a good match"],
      alternatives: [],
      nearMatches: near,
    };
  }

  const recommended = pick(survivors, preferred);
  const chosen = survivors.find((c) => c.result === recommended.result)!;
  const others = order(survivors.filter((c) => c !== chosen), preferred);
  // Between remakes the question is which film, so each year gets a row first.
  const remakes = request.year === undefined
    ? [...years].filter((y) => y !== chosen.release.year).map((y) => pick(others.filter((c) => c.release.year === y), preferred).result)
    : [];
  const listed = [
    ...others.filter((c) => remakes.includes(c.result)),
    ...others.filter((c) => !remakes.includes(c.result)),
  ].slice(0, RANKING.maxAlternatives);

  const reasons = doubts(chosen, request, [...years].sort(), preferred);
  return {
    nextStep: reasons.length > 0 ? "ask_user" : "download",
    reasons,
    recommended: strip(recommended),
    alternatives: listed.map((c) => strip({ ...c, why: describe(c, preferred) })),
    nearMatches: [],
  };
}

function strip({ result, release, healthKnown, why }: RankedRelease): RankedRelease {
  return { result, release, healthKnown, why };
}

function describe(c: Candidate, preferred: Resolution): string {
  const notes = [
    c.exact ? "" : "a pack, not exactly what was asked for",
    c.unclear ? "episode numbering unclear" : "",
    c.foreign ?? "",
    c.release.resolution === undefined ? "resolution unknown" : c.release.resolution !== preferred ? `${c.release.resolution}p` : "",
    healthy(c) ? "" : "few seeders",
  ].filter(Boolean);
  return notes.length > 0 ? notes.join("; ") : "also a good match";
}
