import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "./config";
import { configFile } from "./paths";
import { applyIndexers, parseIndexers } from "./indexers";
import { CUSTOM_SOURCES, setCustomSources } from "../sources/registry";
import { setBindAddress, uninstallBindShim, unroutableAddress } from "../util/bind";

const URL_OK = "https://feeds.example/search?q={query}&key=s3cret";

async function writeConfig(value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  await fs.writeFile(configFile, typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

afterEach(async () => {
  setCustomSources([]);
  await fs.rm(configFile, { force: true });
});

describe("parseIndexers", () => {
  it("reads nothing from a config with no indexers", () => {
    expect(parseIndexers(undefined)).toEqual({ sources: [], problems: [] });
  });

  it("turns an entry into a source under its own id, label and tabs", () => {
    const { sources, problems } = parseIndexers([
      { name: "My Index", url: URL_OK, categories: ["movies", "TV", "movies"] },
    ]);
    expect(problems).toEqual([]);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      id: "custom:my-index",
      label: "My Index",
      groups: ["Movies", "TV"],
      homepage: "https://feeds.example",
      reportsHealth: false,
    });
  });

  it("leaves a source with no categories under All only", () => {
    const { sources } = parseIndexers([{ name: "mine", url: URL_OK }]);
    expect(sources[0]!.groups).toBeUndefined();
  });

  it("skips what it cannot use and says why, without quoting the url", () => {
    const { sources, problems } = parseIndexers([
      { name: "ok", url: URL_OK },
      { name: "ok", url: URL_OK },
      { name: "plain", url: "https://feeds.example/latest.xml?key=s3cret" },
      { name: "ftp", url: "ftp://feeds.example/{query}?key=s3cret" },
      { name: "typo", url: URL_OK, categories: ["music"] },
      { url: URL_OK },
      "nonsense",
    ]);
    expect(sources.map((s) => s.id)).toEqual(["custom:ok"]);
    expect(problems).toEqual([
      'indexer "ok" skipped: its name is already used above',
      'indexer "plain" skipped: its url has no {query}',
      'indexer "ftp" skipped: it needs a "url" starting with http:// or https://',
      'indexer "typo" skipped: unknown category "music" (games, movies, tv, anime)',
      'indexer #6 skipped: it needs a "name" with a letter or digit in it',
      'indexer #7 skipped: it needs a "name" with a letter or digit in it',
    ]);
    expect(problems.join(" ")).not.toContain("s3cret");
  });

  it("keeps an indexer on this machine reachable while torlink is bound to an interface", async () => {
    const feed = `<rss><channel><item><title>Local</title><link>magnet:?xt=urn:btih:${"a".repeat(40)}</link></item></channel></rss>`;
    const hosts: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      hosts.push(req.headers.host);
      res.end(feed);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const { sources } = parseIndexers([
        { name: "local", url: `http://localhost:${port}/api?q={query}` },
      ]);
      // An address this host does not have: every bound connection fails.
      setBindAddress(unroutableAddress());
      const results = await sources[0]!.search("x");
      expect(results.map((r) => r.name)).toEqual(["Local"]);
      expect(hosts).toEqual([`127.0.0.1:${port}`]);
    } finally {
      uninstallBindShim();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("refuses an indexers value that is not a list", () => {
    expect(parseIndexers({ name: "mine" }).problems).toEqual(['"indexers" must be a list']);
  });
});

describe("applyIndexers", () => {
  it("adds config.json's indexers as custom sources", async () => {
    await writeConfig({ indexers: [{ name: "mine", url: URL_OK, categories: ["movies"] }] });

    expect(await applyIndexers()).toEqual([]);
    expect(CUSTOM_SOURCES.map((s) => s.id)).toEqual(["custom:mine"]);
    expect(CUSTOM_SOURCES[0]!.label).toBe("mine");
    expect(CUSTOM_SOURCES[0]!.groups).toEqual(["Movies"]);
  });

  it("changes nothing when there is no config file", async () => {
    expect(await applyIndexers()).toEqual([]);
    expect(CUSTOM_SOURCES).toHaveLength(0);
  });

  it("reports a config file that is not JSON", async () => {
    await writeConfig('{ "indexers": [ }');
    expect(await applyIndexers()).toEqual([
      "the file is not valid JSON, so nothing in it was read",
    ]);
  });
});

describe("loadConfig", () => {
  it("reads the download dir and trackers, defaulting both", async () => {
    await writeConfig({ downloadDir: "/mine", trackers: ["udp://t.example:1/announce"] });
    expect(await loadConfig()).toEqual({
      downloadDir: "/mine",
      trackers: ["udp://t.example:1/announce"],
    });
  });

  it("falls back to the default dir and no trackers", async () => {
    await writeConfig({ downloadDir: 4, trackers: "udp://x" });
    const cfg = await loadConfig();
    expect(cfg.downloadDir).toContain("torlink");
    expect(cfg.trackers).toEqual([]);
  });
});

describe("parseIndexers and a login in the url", () => {
  it("skips the indexer and says why, instead of an indexer that never answers", () => {
    const { sources, problems } = parseIndexers([
      { name: "auth", url: "https://user:hunter2@host.example/api?q={query}" },
    ]);
    expect(sources).toEqual([]);
    expect(problems).toEqual([
      'indexer "auth" skipped: its url carries a login (user:pass@), which torlink does not send',
    ]);
  });
});

describe("a config file saved with a byte order mark", () => {
  // What an editor or a Windows shell puts in front of the file: nothing an
  // editor shows, and JSON.parse refuses it.
  const written = { downloadDir: "/mine", indexers: [{ name: "mine", url: URL_OK }] };
  const saves: [string, Buffer][] = [
    ["UTF-8", Buffer.from(`\uFEFF${JSON.stringify(written)}`, "utf8")],
    ["UTF-16", Buffer.from(`\uFEFF${JSON.stringify(written)}`, "utf16le")],
  ];

  it.each(saves)("is read as the %s it is", async (_name, bytes) => {
    await fs.mkdir(path.dirname(configFile), { recursive: true });
    await fs.writeFile(configFile, bytes);

    expect(await applyIndexers()).toEqual([]);
    expect(CUSTOM_SOURCES[0]!.id).toBe("custom:mine");
    const config = await loadConfig();
    expect(config).toMatchObject({ downloadDir: "/mine" });
  });
});
