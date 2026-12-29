import { HELP_TOPICS, type HelpTopic } from "./help";

export type CliCommand =
  | { kind: "usage" }
  | { kind: "invalid"; arg: string }
  | { kind: "help"; topic?: HelpTopic }
  | { kind: "version" }
  | { kind: "mcp"; interface?: string }
  | { kind: "mcp-worker" };

export function isHelpTopic(s: string): s is HelpTopic {
  // hasOwn, not `in`: "constructor" is `in` every object through the prototype.
  return Object.hasOwn(HELP_TOPICS, s);
}

// args -> the command they mean. The MCP server's stdin and stdout belong to
// the protocol, so its only flag is the interface to bind.
export function parseCliArgs(args: string[]): CliCommand {
  if (args.length === 0) return { kind: "usage" };
  const [cmd, ...rest] = args;
  switch (cmd) {
    case "help": {
      const t = rest[0];
      return rest.length === 0
        ? { kind: "help" }
        : t && isHelpTopic(t)
          ? { kind: "help", topic: t }
          : { kind: "invalid", arg: t ?? "help" };
    }
    case "--help":
    case "-h":
      return { kind: "help" };
    case "--version":
    case "-v":
      return { kind: "version" };
    case "mcp": {
      let interfaceName: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === "--interface") {
          const value = rest[++i];
          if (!value) return { kind: "invalid", arg: "--interface" };
          interfaceName = value;
        } else {
          return { kind: "invalid", arg: a };
        }
      }
      return { kind: "mcp", ...(interfaceName ? { interface: interfaceName } : {}) };
    }
    case "mcp-worker":
      return rest.length === 0 ? { kind: "mcp-worker" } : { kind: "invalid", arg: rest[0]! };
    default:
      return { kind: "invalid", arg: cmd ?? "" };
  }
}
