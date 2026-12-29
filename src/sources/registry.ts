import type { Source } from "./types";

// The indexers the user added in config.json (config/indexers.ts), filled in
// place at startup before anything searches, so every reader sees the same
// list without being handed it.
const customs: Source[] = [];

export const CUSTOM_SOURCES: readonly Source[] = customs;

export function setCustomSources(custom: readonly Source[]): void {
  customs.length = 0;
  customs.push(...custom);
}
