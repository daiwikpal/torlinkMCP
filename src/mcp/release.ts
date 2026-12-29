import type { MediaType } from "./rank";

export type Resolution = 480 | 720 | 1080 | 2160;
export type ReleaseSource = "Remux" | "BluRay" | "WEB-DL" | "WEBRip" | "WEB" | "HDTV" | "DVDRip";
export type Codec = "x264" | "x265" | "AV1";

// What a release name says about itself. A field the name does not settle is
// left undefined, never guessed: ranking turns a gap into a question.
export interface Release {
  title: string;
  // Other names for the same thing, from "Romaji | English" and "Romaji (English)".
  aliases: string[];
  year?: number;
  season?: number;
  seasonEnd?: number;
  episode?: number;
  episodeEnd?: number;
  // More than one episode: a season, a range or a complete series.
  pack: boolean;
  resolution?: Resolution;
  source?: ReleaseSource;
  codec?: Codec;
  // Languages named by the release, other than as subtitles.
  languages: string[];
  dubbed: boolean;
  dualAudio: boolean;
  cam: boolean;
  stereo3d: boolean;
}

const RESOLUTIONS: [RegExp, Resolution][] = [
  [/\b(?:2160[pi]|4k|uhd|3840x\d{4})\b/i, 2160],
  [/\b(?:1080[pi]|1920x\d{3,4})\b/i, 1080],
  [/\b(?:720[pi]|1280x\d{3})\b/i, 720],
  [/\b(?:480[pi]|576[pi]|540p|360p|(?:640|720|848|854)x\d{3})\b/i, 480],
];

// Tags no title is likely to hold, so the first of them ends the title.
const SOURCES: [RegExp, ReleaseSource][] = [
  [/\b(?:bd)?remux\b/i, "Remux"],
  [/\b(?:blu-?ray|b[dr]-?rip)\b/i, "BluRay"],
  [/\bweb-?dl\b/i, "WEB-DL"],
  [/\bweb-?rip\b/i, "WEBRip"],
  [/\b(?:hdtv|pdtv)(?:rip)?\b/i, "HDTV"],
  [/\bdvd-?rip\b/i, "DVDRip"],
];
const CODECS: [RegExp, Codec][] = [
  [/\b(?:[xh] ?265|hevc)\b/i, "x265"],
  [/\bav1\b/i, "AV1"],
  [/\b(?:[xh] ?264|avc)\b/i, "x264"],
];
const CAM = /\b(?:hd-?cam|cam-?rip|telesync|hd-?ts|telecine|hd-?tc|dvd-?scr|screener|pre-?dvd)(?:rip)?\b/i;

// The same kinds of tag, but also ordinary words (Charlotte's Web, Cam): read
// only in what follows the title.
const WEAK_SOURCES: [RegExp, ReleaseSource][] = [
  [/\bbd\b/i, "BluRay"],
  [/\bweb\b/i, "WEB"],
  [/\bdvd\b/i, "DVDRip"],
];
const WEAK_CAM = /\b(?:cam|ts|tc|scr)\b/i;

const STEREO_3D = /\b(?:3d|h-?sbs|h-?ou)\b/i;
// How Chinese fansub groups mark subtitles burned into the picture.
const CHINESE_SUBS = /[简繁]|字幕|\b(?:chs|cht)\b/iu;

const LANGUAGES: [RegExp, string][] = [
  [/\b(?:english|eng)\b/i, "English"],
  [/\b(?:japanese|jpn)\b/i, "Japanese"],
  [/\b(?:french|truefrench|vff|vfq|vostfr)\b/i, "French"],
  [/\b(?:german|deutsch)\b/i, "German"],
  [/\b(?:italian|ita)\b/i, "Italian"],
  [/\b(?:spanish|latino|castellano|esp)\b/i, "Spanish"],
  [/\b(?:portuguese|dublado)\b/i, "Portuguese"],
  [/\b(?:hindi|hin)\b/i, "Hindi"],
  [/\btamil\b/i, "Tamil"],
  [/\btelugu\b/i, "Telugu"],
  [/\bmalayalam\b/i, "Malayalam"],
  [/\b(?:korean|kor)\b/i, "Korean"],
  [/\b(?:chinese|mandarin|cantonese)\b/i, "Chinese"],
  [/\b(?:russian|rus)\b|\p{Script=Cyrillic}{3}/iu, "Russian"],
  [/\b(?:ukrainian|ukr)\b/i, "Ukrainian"],
  [/\b(?:polish|lektor)\b/i, "Polish"],
  [/\bturkish\b/i, "Turkish"],
];

interface Marker {
  at: number;
  season?: number;
  seasonEnd?: number;
  episode?: number;
  episodeEnd?: number;
}

const num = (s: string | undefined): number | undefined => (s === undefined ? undefined : Number(s));

function first<T>(text: string, table: [RegExp, T][]): T | undefined {
  return table.find(([re]) => re.test(text))?.[1];
}

function episodeRange(from: string, to: string | undefined): Pick<Marker, "episode" | "episodeEnd"> {
  const episode = Number(from);
  const end = num(to);
  return { episode, ...(end !== undefined && end > episode ? { episodeEnd: end } : {}) };
}

// S01E02, S01E02-E05, 1x02 and S01 mean the same thing under any type.
function strictMarker(text: string): Marker | null {
  let m = /\bS(\d{1,2}) ?E(\d{1,4})(?:(?: ?- ?E?| ?E)(\d{1,4})(?![\dpix]))?/i.exec(text);
  if (m) return { at: m.index, season: Number(m[1]), ...episodeRange(m[2]!, m[3]) };
  m = /\b(\d{1,2})x(\d{2,3})\b/i.exec(text);
  if (m) return { at: m.index, season: Number(m[1]), ...episodeRange(m[2]!, undefined) };
  m = /\bS(\d{1,2})(?: ?- ?S?(\d{1,2})(?=[\s)\]]|$))?\b/i.exec(text);
  if (!m) return null;
  // "S2 - 05" is an episode of season 2, "S01-S03" and "S01-03" are seasons.
  const spaced = / - \d/.test(m[0]);
  const end = spaced ? undefined : num(m[2]);
  return { at: m.index, season: Number(m[1]), ...(end && end > Number(m[1]) ? { seasonEnd: end } : {}) };
}

function wordedSeason(text: string): Marker | null {
  let m = /\bSeasons? (\d{1,2})(?: ?(?:-|~|to|&) ?(\d{1,2})(?=[\s)\]]|$))?/i.exec(text);
  if (m) {
    const spaced = / - \d/.test(m[0]);
    const end = spaced ? undefined : num(m[2]);
    const episode = /^[ ,-]*Episode (\d{1,4})\b/i.exec(text.slice(m.index + m[0].length));
    return {
      at: m.index,
      season: Number(m[1]),
      ...(end && end > Number(m[1]) ? { seasonEnd: end } : {}),
      ...(episode ? { episode: Number(episode[1]) } : {}),
    };
  }
  m = /\b(\d{1,2})(?:st|nd|rd|th) Season\b/i.exec(text);
  return m ? { at: m.index, season: Number(m[1]) } : null;
}

// Anime numbering: "Show - 05", "Show - 05v2", "Show (01-12)", "Show [05]",
// "Show EP05". Years and picture heights are numbers too, and are not episodes.
function looseEpisode(text: string): Marker | null {
  const plausible = (n: string | undefined): boolean =>
    n !== undefined && Number(n) < 1900 && ![480, 720, 1080].includes(Number(n));
  let m = /[\s([](\d{1,4}) ?[-~] ?(\d{1,4})(?=[\s)\]]|$)/.exec(text);
  if (m && m[1]!.length > 1 && plausible(m[2]) && Number(m[2]) > Number(m[1])) {
    return { at: m.index, ...episodeRange(m[1]!, m[2]) };
  }
  m =
    / - (\d{1,4})(?:v\d)?(?=[\s)\]([]|$)/.exec(text) ??
    /[[(](\d{2,4})(?:v\d)?[\])]/.exec(text) ??
    /\bEP? ?(\d{1,4})(?:v\d)?\b/.exec(text);
  return m && plausible(m[1]) ? { at: m.index, ...episodeRange(m[1]!, undefined) } : null;
}

function findMarker(text: string, type: MediaType): Marker | null {
  const strict = strictMarker(text);
  // "Open Season 2" and "Ocean - 11" are films; only a series is numbered in words.
  if (type === "movie" || strict?.episode !== undefined) return strict;
  const season = strict ?? wordedSeason(text);
  if (season?.episode !== undefined || season?.seasonEnd !== undefined) return season;
  const episode = looseEpisode(text);
  if (!season || !episode) return season ?? episode;
  return { ...season, ...episode, at: Math.min(season.at, episode.at) };
}

// The last year ahead of the tags, so "Blade Runner 2049 2017" is from 2017.
// One that opens the name is the title (1917), and one still to come is no
// release date (Blade Runner 2049, undated).
function findYear(text: string, end: number): { at: number; year: number } | null {
  const latest = new Date().getFullYear() + 1;
  let found: { at: number; year: number } | null = null;
  for (const m of text.slice(0, end).matchAll(/\b(19\d{2}|20\d{2})\b/g)) {
    const year = Number(m[1]);
    if (year <= latest && /[\p{L}\p{N}]/u.test(text.slice(0, m.index))) found = { at: m.index, year };
  }
  return found;
}

const tidy = (s: string): string => s.replace(/[\s\-–:|/([\])]+$/u, "").replace(/^[\s\-–:|/([\])]+/u, "").trim();

function splitTitles(raw: string): string[] {
  const inner = [...raw.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]!);
  const outer = raw.replace(/\([^)]*\)/g, " ").split(/\s[|/]\s|\baka\b/i);
  return [...outer, ...inner].map(tidy).filter(Boolean);
}

export function parseRelease(name: string, type: MediaType = "movie"): Release {
  const text = name
    .replace(/\.(?:mkv|mp4|avi|ts|m2ts|m4v|wmv)$/i, "")
    .replace(/^\s*(?:\[\s*)?www\.\S+(?:\s*\])?\s*(?:-\s*)?/i, "")
    .replace(/[._]/g, " ")
    // The group's own tag; a film can open with a bracket as well ([REC] 2007).
    .replace(type === "movie" ? /^\s*\[[^\]]*\]\s*(?=\p{L})/u : /^\s*(?:\[[^\]]*\]|【[^】]*】)\s*(?=\S)/u, "")
    .replace(/\s+/g, " ")
    .trim();

  const marker = findMarker(text, type);
  const tags = [...RESOLUTIONS, ...SOURCES, ...CODECS].map(([re]) => text.search(re));
  const ends = [...tags, text.search(CAM), text.search(/ \[| \bbatch\b/i), marker?.at ?? -1].filter((at) => at > 0);
  const tagsAt = Math.min(text.length, ...ends);
  const year = findYear(text, tagsAt);
  const titleEnd = Math.min(tagsAt, year?.at ?? tagsAt);
  const [title = tidy(text.slice(0, titleEnd)), ...aliases] = splitTitles(text.slice(0, titleEnd));
  const rest = text.slice(titleEnd);

  // "Multi-Subs" and "English Subs" say nothing about the audio.
  const audio = rest.replace(/\b[\p{L}]+[ -]?(?:subs?|subbed|subtitles?)\b/giu, " ");
  const dualAudio = /\b(?:dual|multi)(?:[ -]?audio)?\b/i.test(audio);
  const resolution = first(text, RESOLUTIONS);
  const source = first(text, SOURCES) ?? first(rest, WEAK_SOURCES);
  const codec = first(text, CODECS);
  const complete = /\b(?:complete|batch)\b/i.test(rest);
  const { at: _at, ...numbering } = marker ?? { at: 0 };

  return {
    title,
    aliases,
    ...(year ? { year: year.year } : {}),
    ...numbering,
    pack:
      marker?.episodeEnd !== undefined ||
      (marker?.season !== undefined && marker.episode === undefined) ||
      (complete && marker?.episode === undefined),
    ...(resolution ? { resolution } : {}),
    ...(source ? { source } : {}),
    ...(codec ? { codec } : {}),
    languages: [
      ...LANGUAGES.filter(([re]) => re.test(audio)).map(([, language]) => language),
      ...(CHINESE_SUBS.test(text) && !/\b(?:chinese|mandarin|cantonese)\b/i.test(audio) ? ["Chinese"] : []),
    ],
    dubbed: /\b(?:dub|dubbed|dublado)\b/i.test(audio),
    dualAudio,
    cam: CAM.test(text) || WEAK_CAM.test(rest),
    stereo3d: STEREO_3D.test(rest),
  };
}
