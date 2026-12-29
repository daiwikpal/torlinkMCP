import { beforeEach, describe, expect, it, vi } from "vitest";
import { imdbIdsFor } from "./tvmaze";

const mockFetch = vi.hoisted(() => vi.fn());
vi.mock("../util/net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../util/net")>()),
  fetchResilient: mockFetch,
}));

const show = (name: string, imdb: string | null) => ({ show: { name, externals: { imdb } } });
const answer = (body: unknown, ok = true) => mockFetch.mockResolvedValue({ ok, json: async () => body });

beforeEach(() => {
  mockFetch.mockReset();
});

describe("imdbIdsFor", () => {
  it("gives the id without its tt, leading zeros kept", async () => {
    answer([show("The Wire", "tt0306414")]);
    expect(await imdbIdsFor("the wire")).toEqual(["0306414"]);
    expect(new URL(mockFetch.mock.calls[0]![0]).searchParams.get("q")).toBe("the wire");
  });

  it("takes only shows of that name, however it is written", async () => {
    answer([show("Sh\u014dgun", "tt2788316"), show("Shogun", "tt0080274"), show("Shogun World", "tt1")]);
    expect(await imdbIdsFor("Shogun")).toEqual(["2788316", "0080274"]);
    answer([show("Grey's Anatomy", "tt0413573")]);
    expect(await imdbIdsFor("Greys Anatomy")).toEqual(["0413573"]);
  });

  it("answers with nothing when TVMaze has no id, or no answer", async () => {
    answer([show("Severance", null)]);
    expect(await imdbIdsFor("Severance")).toEqual([]);
    answer({}, false);
    expect(await imdbIdsFor("Severance")).toEqual([]);
    mockFetch.mockRejectedValue(new Error("offline"));
    expect(await imdbIdsFor("Severance")).toEqual([]);
  });
});
