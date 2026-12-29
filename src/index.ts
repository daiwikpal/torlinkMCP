import { parseCliArgs } from "./cli/args";
import { HELP_TEXT, helpText } from "./cli/help";
import { armInterface } from "./download/network";
import { containUnhandledRejections, logCrash } from "./util/crashlog";
import { VERSION } from "./version";

const cmd = parseCliArgs(process.argv.slice(2));

if (cmd.kind === "help") {
  console.log(helpText(cmd.topic));
  process.exit(0);
}

if (cmd.kind === "version") {
  console.log(`torlink v${VERSION}`);
  process.exit(0);
}

if (cmd.kind === "usage" || cmd.kind === "invalid") {
  if (cmd.kind === "invalid") console.error(`error: unknown argument '${cmd.arg}'\n`);
  console.error(HELP_TEXT);
  process.exit(1);
}

// --interface rides on the environment from here, the way TORLINK_NO_UTP
// does: the server, and every worker it forks, read it there. The bind is
// armed now, before anything can open a socket (#164).
if (cmd.kind === "mcp" && cmd.interface) process.env.TORLINK_INTERFACE = cmd.interface;
if (process.env.TORLINK_INTERFACE) armInterface(process.env.TORLINK_INTERFACE);

// An unhandled promise rejection must never take the process down: webtorrent
// can produce one from inside its own async internals where no caller's
// try/catch or error event can reach (see util/crashlog.ts). Contained and
// logged; stderr is safe to write on — stdout is the protocol channel.
containUnhandledRejections({ echo: true });

function fail(err: unknown): never {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

process.on("uncaughtException", (err) => {
  logCrash("uncaughtException", err);
  console.error(err);
  process.exit(1);
});

if (cmd.kind === "mcp") {
  void import("./mcp/server")
    .then(({ runMcp }) => runMcp())
    .catch(fail);
} else {
  // mcp-worker: forked by the mcp server, one per download. stdout is unused
  // (stderr is inherited), so nothing here has to guard the protocol channel.
  void import("./mcp/worker")
    .then(({ runMcpWorker }) => runMcpWorker())
    .then((code) => process.exit(code))
    .catch(fail);
}
