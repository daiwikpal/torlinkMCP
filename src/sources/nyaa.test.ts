import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../util/net", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../util/net")>();
  return { ...mod, fetchResilient: vi.fn() };
});

import { fetchResilient } from "../util/net";
import { nyaa, nyaaAnime } from "./nyaa";

const feed = (captured: { url?: string }) => {
  vi.mocked(fetchResilient).mockImplementation(async (url) => {
    captured.url = String(url);
    return new Response("<rss><channel></channel></rss>", { status: 200 });
  });
};

describe("nyaa categories", () => {
  afterEach(() => vi.mocked(fetchResilient).mockReset());

  it("the registered source searches every category", async () => {
    const captured: { url?: string } = {};
    feed(captured);
    await nyaa.search("frieren");
    expect(captured.url).toContain("c=0_0");
  });

  it("nyaaAnime searches only the anime category and is unregistered", async () => {
    const captured: { url?: string } = {};
    feed(captured);
    await nyaaAnime.search("frieren");
    expect(captured.url).toContain("c=1_0");
    const { SOURCES } = await import("./registry");
    expect(SOURCES).not.toContain(nyaaAnime);
  });
});
