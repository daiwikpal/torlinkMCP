import { describe, it, expect } from "vitest";
import { parseCliArgs } from "./args";

describe("parseCliArgs", () => {
  it("no args prints help to stderr and exits 1", () => {
    expect(parseCliArgs([])).toEqual({ kind: "usage" });
  });

  it("parses version and help flags", () => {
    expect(parseCliArgs(["--version"])).toEqual({ kind: "version" });
    expect(parseCliArgs(["-v"])).toEqual({ kind: "version" });
    expect(parseCliArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["-h"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["help"])).toEqual({ kind: "help" });
  });

  it("parses help topics", () => {
    expect(parseCliArgs(["help", "mcp"])).toEqual({ kind: "help", topic: "mcp" });
    expect(parseCliArgs(["help", "network"])).toEqual({ kind: "help", topic: "network" });
    expect(parseCliArgs(["help", "config"])).toEqual({ kind: "help", topic: "config" });
  });

  it("rejects unknown help topics", () => {
    expect(parseCliArgs(["help", "seed"]).kind).toBe("invalid");
  });

  it("mcp takes only --interface", () => {
    expect(parseCliArgs(["mcp"])).toEqual({ kind: "mcp" });
    expect(parseCliArgs(["mcp", "--interface", "wg0"])).toEqual({ kind: "mcp", interface: "wg0" });
    expect(parseCliArgs(["mcp", "--interface", "10.2.0.2"])).toEqual({ kind: "mcp", interface: "10.2.0.2" });
  });

  it("mcp rejects anything else", () => {
    expect(parseCliArgs(["mcp", "--port", "9161"]).kind).toBe("invalid");
    expect(parseCliArgs(["mcp", "--interface"]).kind).toBe("invalid");
    expect(parseCliArgs(["mcp", "wg0"]).kind).toBe("invalid");
  });

  it("mcp-worker takes no args", () => {
    expect(parseCliArgs(["mcp-worker"])).toEqual({ kind: "mcp-worker" });
    expect(parseCliArgs(["mcp-worker", "x"]).kind).toBe("invalid");
  });

  it("rejects removed commands and unknown args", () => {
    for (const cmd of ["search", "seed", "watch", "serve", "files", "attach", "update", "--nope", "hello"]) {
      expect(parseCliArgs([cmd]).kind).toBe("invalid");
    }
  });
});
