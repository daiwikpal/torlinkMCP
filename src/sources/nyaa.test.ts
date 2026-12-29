import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../util/net", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../util/net")>();
  return { ...mod, fetchResilient: vi.fn() };
});

import { fetchResilient } from "../util/net";
import { nyaa } from "./nyaa";

const feed = (captured: { url?: string }) => {
  vi.mocked(fetchResilient).mockImplementation(async (url) => {
    captured.url = String(url);
    return new Response("<rss><channel></channel></rss>", { status: 200 });
  });
};

describe("nyaa", () => {
  afterEach(() => vi.mocked(fetchResilient).mockReset());

  it("searches only the anime category", async () => {
    const captured: { url?: string } = {};
    feed(captured);
    await nyaa.search("frieren");
    expect(captured.url).toContain("c=1_0");
  });
});
