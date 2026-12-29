import { describe, expect, it } from "vitest";
import { configFile } from "../config/paths";
import { parseCliArgs } from "./args";
import { HELP_TEXT, HELP_TOPICS, helpText, type HelpTopic } from "./help";

const topics = Object.keys(HELP_TOPICS) as HelpTopic[];
const pages = [HELP_TEXT, ...topics.map((t) => HELP_TOPICS[t])];

describe("help pages", () => {
  it("keeps the card to one screen", () => {
    expect(HELP_TEXT.trimEnd().split("\n").length).toBeLessThanOrEqual(48);
  });

  it("keeps every line within 80 columns", () => {
    // The config file's path is as long as this machine makes it.
    const wide = pages.flatMap((p) => p.split("\n")).filter((l) => l.length > 80 && !l.includes(configFile));
    expect(wide).toEqual([]);
  });

  it("names the flag and every topic on the card", () => {
    expect(HELP_TEXT).toMatch(/\s--interface\s/);
    expect(HELP_TEXT).toMatch(/\s--version\s/);
    const more = HELP_TEXT.slice(HELP_TEXT.indexOf("\nmore\n"));
    for (const topic of topics) expect(more).toMatch(new RegExp(`\\b${topic}\\b`));
  });

  it("prints where the config file is", () => {
    expect(HELP_TOPICS.config).toContain(configFile);
  });

  it("config topic covers the fields the MCP server reads", () => {
    for (const field of ["downloadDir", "trackers", "indexers"]) {
      expect(HELP_TOPICS.config).toContain(field);
    }
  });
});

describe("asking for help", () => {
  it("opens the card with no topic", () => {
    expect(parseCliArgs(["help"])).toEqual({ kind: "help" });
    expect(helpText()).toBe(HELP_TEXT);
  });

  it("opens a topic by name", () => {
    for (const topic of topics) {
      expect(parseCliArgs(["help", topic])).toEqual({ kind: "help", topic });
      expect(helpText(topic)).toBe(HELP_TOPICS[topic]);
    }
  });

  it("refuses a topic it does not have", () => {
    expect(parseCliArgs(["help", "nope"]).kind).toBe("invalid");
    expect(parseCliArgs(["help", "constructor"]).kind).toBe("invalid");
  });
});
