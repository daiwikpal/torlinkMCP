import { fetchResilient, HttpError, USER_AGENT } from "../util/net";
import { buildMagnet } from "./magnet";
import { imdbIdsFor } from "./tvmaze";
import type { SearchOptions, Source, TorrentResult } from "./types";

const API = "https://eztvx.to/api/get-torrents";

// EZTV's API takes no text query. limit, page and imdb_id are the only inputs
// it reads -- keywords, q, search and title are accepted and ignored, every one
// of them answering with the same unfiltered latest page -- and the HTML search
// route is behind Cloudflare on every mirror (eztvx.to, eztv.re, eztv.wf,
// eztv.tf, eztv.yt, eztv1.xyz all answer /search/ with 403 "Just a moment").
// So a show name has to become an imdb_id before EZTV can answer it. TVMaze
// (tvmaze.ts) knows that mapping for nearly every show. Where it does not, or
// is down, EZTV's own feed is the fallback: every row carries its show's
// imdb_id, but the feed only spans a couple of days.
const PAGE_LIMIT = 100; // above 100 the API quietly answers with 30
const INDEX_PAGES = 10; // ~1000 rows, ~250 distinct shows, ~2.5 days of releases
const MAX_SHOWS = 2;
const MAX_PAGES = 10; // of one show's catalogue, newest first
const MAX_RESULTS = 100; // one API page's worth, like every other query here

// The recent feed is the same for every query, so it is fetched once and shared
// instead of per query, on the same five-minute life the per-query cache in
// cache.ts uses.
const INDEX_TTL_MS = 5 * 60 * 1000;
let index: { at: number; rows: EztvTorrent[] } | null = null;

interface EztvTorrent {
  title?: string;
  filename?: string;
  hash?: string;
  magnet_url?: string;
  imdb_id?: string;
  seeds?: number;
  peers?: number;
  size_bytes?: string | number;
  date_released_unix?: number;
}
interface EztvResponse {
  torrents_count?: number;
  torrents?: EztvTorrent[];
}

async function fetchPage(
  params: Record<string, string>,
  opts: SearchOptions,
  retries: number,
): Promise<{ rows: EztvTorrent[]; total: number }> {
  const qs = new URLSearchParams({ limit: String(PAGE_LIMIT), ...params });
  const res = await fetchResilient(`${API}?${qs.toString()}`, {
    headers: { "User-Agent": USER_AGENT },
    signal: opts.signal,
    retries,
  });
  if (!res.ok) throw new HttpError(res.status, `EZTV returned ${res.status}`);
  const json = (await res.json()) as EztvResponse;
  return { rows: json.torrents ?? [], total: Number(json.torrents_count) || 0 };
}

// Everything EZTV has for one show, up to MAX_PAGES. A first page that fails
// says EZTV is unreachable; a later one only makes the answer shorter.
async function catalogue(imdb_id: string, opts: SearchOptions): Promise<EztvTorrent[]> {
  const first = await fetchPage({ page: "1", imdb_id }, opts, 1);
  const pages = Math.min(Math.ceil(first.total / PAGE_LIMIT), MAX_PAGES);
  const rest = await Promise.all(
    Array.from({ length: Math.max(pages - 1, 0) }, (_, i) =>
      fetchPage({ page: String(i + 2), imdb_id }, opts, 0).then(({ rows }) => rows, () => []),
    ),
  );
  return [...first.rows, ...rest.flat()];
}

async function recentIndex(opts: SearchOptions): Promise<EztvTorrent[]> {
  const now = Date.now();
  if (index && now - index.at < INDEX_TTL_MS) return index.rows;

  // Page 1 is the request EZTV has always made here, and it still decides
  // whether the source is reachable at all. The deeper pages only widen the
  // window, so one of them failing narrows the search instead of breaking it.
  const pages = Array.from({ length: INDEX_PAGES }, (_, i) =>
    fetchPage({ page: String(i + 1) }, opts, i === 0 ? 1 : 0).then(({ rows }) => rows),
  );
  const guarded = pages.map((p, i) => (i === 0 ? p : p.catch(() => [] as EztvTorrent[])));
  const rows = (await Promise.all(guarded)).flat();
  index = { at: now, rows };
  return rows;
}

function haystack(t: EztvTorrent): string {
  return `${t.title ?? ""} ${t.filename ?? ""}`.toLowerCase();
}

function matches(t: EztvTorrent, tokens: string[]): boolean {
  const name = haystack(t);
  return tokens.every((token) => name.includes(token));
}

function toResult(t: EztvTorrent): TorrentResult | null {
  const hash = (t.hash ?? "").toLowerCase();
  const name = t.title || t.filename || hash;
  const magnet = t.magnet_url || (hash ? buildMagnet(hash, name) : "");
  if (!magnet || !hash) return null;
  return {
    infoHash: hash,
    name,
    sizeBytes: Number(t.size_bytes ?? 0) || 0,
    seeders: t.seeds ?? 0,
    leechers: t.peers ?? 0,
    source: "eztv",
    magnet,
    added: t.date_released_unix,
  };
}

// A show's own catalogue overlaps the recent feed by definition, so the same
// hash arrives twice; keep the first and stop there.
function toResults(rows: EztvTorrent[]): TorrentResult[] {
  const byHash = new Map<string, TorrentResult>();
  for (const row of rows) {
    const r = toResult(row);
    if (r && !byHash.has(r.infoHash)) byHash.set(r.infoHash, r);
  }
  return [...byHash.values()];
}

function showIdsOf(hits: EztvTorrent[]): string[] {
  const ids: string[] = [];
  for (const t of hits) {
    const id = (t.imdb_id ?? "").trim();
    if (!id || id === "0" || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length === MAX_SHOWS) break;
  }
  return ids;
}

// "Severance S01E02" is a show, a season and an episode; the last two are
// optional.
function splitQuery(q: string): { show: string; season?: number; episode?: number } {
  const m = /^(.+?)\s+S(\d{1,2})(?:E(\d{1,4}))?$/i.exec(q);
  if (!m) return { show: q };
  return { show: m[1]!, season: Number(m[2]), ...(m[3] ? { episode: Number(m[3]) } : {}) };
}

// A pack of the season is kept for an episode as well, since it holds it.
function isPart(t: EztvTorrent, season?: number, episode?: number): boolean {
  if (season === undefined) return true;
  const m = /\bS(\d{1,2})(?:[ .]?E(\d{1,4}))?/i.exec(t.title || t.filename || "");
  if (!m || Number(m[1]) !== season) return false;
  return episode === undefined || m[2] === undefined || Number(m[2]) === episode;
}

async function searchRecent(q: string, opts: SearchOptions): Promise<TorrentResult[]> {
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const recent = await recentIndex(opts);
  const hits = recent.filter((t) => matches(t, tokens));

  const catalogues = await Promise.all(
    showIdsOf(hits).map((imdb_id) =>
      fetchPage({ page: "1", imdb_id }, opts, 0).then(({ rows }) => rows, () => []),
    ),
  );

  const rows = [...hits, ...catalogues.flat().filter((t) => matches(t, tokens))];
  return toResults(rows)
    .sort((a, b) => b.seeders - a.seeders)
    .slice(0, MAX_RESULTS);
}

async function search(query: string, opts: SearchOptions = {}): Promise<TorrentResult[]> {
  const q = query.trim();
  if (!q) return [];

  const { show, season, episode } = splitQuery(q);
  const ids = await imdbIdsFor(show, opts);
  const rows = (await Promise.all(ids.map((id) => catalogue(id, opts)))).flat();
  // The id already says which show a row is, so its name is not checked again:
  // EZTV writes Greys Anatomy where the query says Grey's.
  const found = toResults(rows.filter((t) => isPart(t, season, episode)));
  if (found.length > 0) return found.sort((a, b) => b.seeders - a.seeders);
  return rows.length > 0 ? [] : searchRecent(q, opts);
}

export const eztv: Source = {
  id: "eztv",
  label: "EZTV",
  groups: ["TV"],
  homepage: "https://eztvx.to",
  reportsHealth: true,
  search,
};
