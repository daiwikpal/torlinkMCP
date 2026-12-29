import { fetchResilient, USER_AGENT } from "../util/net";
import type { SearchOptions } from "./types";

// TVMaze's public API (no key) turns a show's name into its IMDb id, which is
// the only thing EZTV can be asked for. It is a lookup, not a source: nothing
// it returns is ever listed.
const API = "https://api.tvmaze.com/search/shows";

// Remakes share a name (Shogun, Battlestar Galactica), and the query does not
// say which is meant.
const MAX_IDS = 2;

interface TvmazeHit {
  show?: { name?: string; externals?: { imdb?: string | null } | null };
}

const nameKey = (name: string): string =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}]/gu, "");

// The ids EZTV would know a show by: digits only, best match first. Empty when
// TVMaze has no such show or cannot be reached, so the caller can try without.
export async function imdbIdsFor(show: string, opts: SearchOptions = {}): Promise<string[]> {
  try {
    const res = await fetchResilient(`${API}?${new URLSearchParams({ q: show }).toString()}`, {
      headers: { "User-Agent": USER_AGENT },
      signal: opts.signal,
      retries: 1,
    });
    if (!res.ok) return [];
    const hits = (await res.json()) as TvmazeHit[];
    if (!Array.isArray(hits)) return [];
    // The search is fuzzy: only a show of that very name is the one meant.
    const ids = hits
      .filter((hit) => nameKey(hit.show?.name ?? "") === nameKey(show))
      .map((hit) => /^tt(\d+)$/.exec(hit.show?.externals?.imdb ?? "")?.[1])
      .filter((id): id is string => id !== undefined);
    return [...new Set(ids)].slice(0, MAX_IDS);
  } catch {
    return [];
  }
}
