import { cachedSearch } from "../sources/cache";
import { bittorrented } from "../sources/bittorrented";
import { eztv } from "../sources/eztv";
import { nyaaAnime } from "../sources/nyaa";
import { SOURCES } from "../sources/registry";
import { subsplease } from "../sources/subsplease";
import { tpbMovies, tpbTv } from "../sources/piratebay";
import { yts } from "../sources/yts";
import {
  CUSTOM_SOURCE_PREFIX,
  LINK_KEY,
  type Source,
  type SourceGroup,
  type SourceId,
  type TorrentResult,
} from "../sources/types";
import { HttpError } from "../util/net";
import { dedupeResults } from "../ui/dedupe";
import { defaultOrder } from "../ui/sort";
import type { MediaRequest } from "./rank";

export interface SearchJob {
  source: Source;
  query: string;
}

export interface SearchOutcome {
  results: TorrentResult[];
  failures: { source: SourceId; error: string }[];
}

// The headless search gives sources 45s; an agent answering in a chat has less
// patience, and a slow index is reported as a failure rather than waited out.
const DEFAULT_TIMEOUT_MS = 15_000;

// After the deadline a source that ignored the abort gets one more second to
// settle; nothing it says after that is waited on. See runSearch in
// cli/search.ts, which works the same way.
const SETTLE_GRACE_MS = 1_000;

const MAX_TIMER_MS = 2 ** 31 - 1;

const CUT_OFF = Symbol("cut off");

// The reason a job failed, safe to hand to an agent: an indexer URL can carry
// the user's key, and the raw error text would repeat it. Same shape as
// cli/search.ts's errorCode.
function failureReason(error: unknown): string {
  if (error instanceof HttpError && error.status > 0) return `HTTP ${error.status}`;
  return "no response";
}

const GROUP_FOR: Record<MediaRequest["type"], SourceGroup> = {
  movie: "Movies",
  show: "TV",
  anime: "Anime",
};

// The indexers the user added in config.json, already applied to SOURCES by
// the caller (applyIndexers). A text source goes down or walls itself off from
// time to time — these are the way back in.
function customSources(type: MediaRequest["type"]): Source[] {
  const group = GROUP_FOR[type];
  return SOURCES.filter(
    (s) => s.id.startsWith(CUSTOM_SOURCE_PREFIX) && s.groups?.includes(group),
  );
}

// The sources each media type is searched on, and the query each is asked.
export function searchJobs(request: MediaRequest): SearchJob[] {
  const { title, year, season, episode } = request;
  const pad = (n: number): string => String(n).padStart(2, "0");
  switch (request.type) {
    case "movie": {
      // YTS only holds films and answers a bare title best; the general
      // indexes — custom ones included — narrow down with the year.
      const withYear = year ? `${title} ${year}` : title;
      return [
        { source: yts, query: title },
        { source: tpbMovies, query: withYear },
        { source: bittorrented, query: withYear },
        ...customSources("movie").map((source) => ({ source, query: withYear })),
      ];
    }
    case "show": {
      const query =
        season !== undefined && episode !== undefined
          ? `${title} S${pad(season)}E${pad(episode)}`
          : season !== undefined
            ? `${title} S${pad(season)}`
            : title;
      return [
        { source: tpbTv, query },
        { source: eztv, query },
        { source: bittorrented, query },
        ...customSources("show").map((source) => ({ source, query })),
      ];
    }
    case "anime": {
      // Nyaa numbers episodes absolutely across seasons, so the main query is
      // title plus zero-padded episode; plenty of groups still tag "S02E05",
      // which earns a second job when both are known. Custom feeds get the
      // absolute-numbering query, SubsPlease the plain title.
      const nyaaQuery = episode !== undefined ? `${title} ${pad(episode)}` : title;
      const jobs: SearchJob[] = [
        { source: nyaaAnime, query: nyaaQuery },
        ...(season !== undefined && episode !== undefined
          ? [{ source: nyaaAnime, query: `${title} S${pad(season)}E${pad(episode)}` }]
          : []),
        { source: subsplease, query: title },
        ...customSources("anime").map((source) => ({ source, query: nyaaQuery })),
      ];
      return jobs;
    }
  }
}

// Run every job at once through cachedSearch. What has arrived by the deadline
// is the answer; a source that has not is a failure. An empty reply after the
// deadline counts as a timeout too — a source cut off mid-way may have dropped
// every row it could not finish.
export async function searchSources(
  jobs: SearchJob[],
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<SearchOutcome> {
  const timeoutMs = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMER_MS);

  // Only the deadline aborts this controller, so its state tells a timeout
  // apart from the caller cancelling through its own signal.
  const deadline = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, deadline.signal])
    : deadline.signal;

  let cut: (value: typeof CUT_OFF) => void = () => {};
  const cutOff = new Promise<typeof CUT_OFF>((resolve) => {
    cut = resolve;
  });
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const deadlineTimer = setTimeout(() => {
    deadline.abort();
    graceTimer = setTimeout(() => cut(CUT_OFF), SETTLE_GRACE_MS);
  }, timeoutMs);

  const attempts = await Promise.all(
    jobs.map(async ({ source, query }) => {
      try {
        const results = await Promise.race([
          cachedSearch(source, query, { signal }),
          cutOff,
        ]);
        if (results === CUT_OFF || (deadline.signal.aborted && results.length === 0)) {
          return { results: [] as TorrentResult[], error: `timed out after ${timeoutMs / 1000}s` };
        }
        return { results, error: null };
      } catch (error) {
        return {
          results: [] as TorrentResult[],
          error: deadline.signal.aborted
            ? `timed out after ${timeoutMs / 1000}s`
            : failureReason(error),
        };
      }
    }),
  );
  // A search that finishes early must not leave the deadline pending, or the
  // process would sit idle until it fired.
  clearTimeout(deadlineTimer);
  clearTimeout(graceTimer);

  const failures: { source: SourceId; error: string }[] = [];
  const failedLabels = new Map<string, string>();
  const collected: TorrentResult[] = [];
  jobs.forEach(({ source }, i) => {
    const attempt = attempts[i]!;
    if (attempt.error !== null) {
      // A source can run more than one job (nyaa's two anime queries); it is
      // only a failure when every one of them failed.
      if (!failedLabels.has(source.label)) failedLabels.set(source.label, attempt.error);
      return;
    }
    failedLabels.delete(source.label);
    for (const row of attempt.results) {
      // Nothing to start a download from: a link-only row (LINK_KEY or a bare
      // .torrent link) gives the agent a dead end, so it is dropped here
      // rather than handed out.
      if (!row.magnet || row.infoHash.startsWith(LINK_KEY)) continue;
      // Copy, never mutate: cachedSearch hands out the same rows the TUI's
      // cache holds, and seeders: 0 reads differently once reportsHealth is
      // folded in.
      collected.push({ ...row, healthKnown: row.healthKnown ?? source.reportsHealth });
    }
  });
  for (const [source, error] of failedLabels) failures.push({ source, error });

  return { results: defaultOrder(dedupeResults(collected)), failures };
}
