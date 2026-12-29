import type { TorrentResult } from "./types";

// torlink's ordering, healthiest first: the one place the merged result list
// is sorted, so every caller hands out the same order.
export function defaultOrder(list: TorrentResult[]): TorrentResult[] {
  return list.sort((a, b) => {
    if (b.seeders !== a.seeders) return b.seeders - a.seeders;
    return (b.added ?? 0) - (a.added ?? 0);
  });
}
