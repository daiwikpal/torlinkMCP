import { promises as fs } from "node:fs";
import { configFile, defaultDownloadDir } from "./paths";
import { decodeText } from "../util/decode";

export interface Config {
  downloadDir: string;
  trackers: string[];
}

export const defaultConfig: Config = {
  downloadDir: defaultDownloadDir,
  trackers: [],
};

export async function loadConfig(): Promise<Config> {
  let raw: string;
  try {
    // Written by hand, so in whatever its editor saved it as (decodeText).
    raw = decodeText(await fs.readFile(configFile));
  } catch {
    return { ...defaultConfig, trackers: [] };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Config>;
    return {
      downloadDir:
        typeof parsed.downloadDir === "string" && parsed.downloadDir
          ? parsed.downloadDir
          : defaultDownloadDir,
      trackers: Array.isArray(parsed.trackers)
        ? parsed.trackers.filter((t): t is string => typeof t === "string" && t.length > 0)
        : [],
    };
  } catch {
    return { ...defaultConfig, trackers: [] };
  }
}
