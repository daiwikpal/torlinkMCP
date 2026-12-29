# torlink

A BitTorrent **MCP server** — search for a release and download it, straight from any MCP client (Claude Desktop, Claude Code, ollmcp). Derived from [baairon/torlink](https://github.com/baairon/torlink) (MIT); this repo is the fork cut down to just the server.

An agent asks for something, torlink searches a short curated list of sources, ranks the releases, and downloads the pick with WebTorrent — each download in its own worker process that exits when done.

## Requirements

- **Node.js v22.15+** (v22.0–22.14 works but can't do the WebRTC opt-out)

## Build

```sh
npm install
npm run build
```

Produces `dist/cli.cjs` — the entry point clients run.

## Use it with a client

**Claude Desktop** — add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "torlink": {
      "command": "/ABSOLUTE/PATH/TO/node",
      "args": ["/ABSOLUTE/PATH/TO/torlink/dist/cli.cjs", "mcp"]
    }
  }
}
```

Desktop apps often lack your shell's `PATH`, so use the full path to Node (`which node`).

**Claude Code:**

```sh
claude mcp add torlink -- /ABSOLUTE/PATH/TO/node /ABSOLUTE/PATH/TO/torlink/dist/cli.cjs mcp
```

## Tools

| Tool | What it does |
| --- | --- |
| `search_media` | Find a release (movie / show / anime). Returns a recommendation, alternatives, and near-misses — says whether to download or ask first. |
| `start_download` | Start a download from a search id. Runs as a task where the client supports them. |
| `get_download` | Live status; absolute file paths once it finishes. |
| `cancel_download` | Stop it (idempotent). Partial files are kept for resuming later. |

## Configuration

`config.json` is optional. It lives in `~/Library/Preferences/torlink` on macOS, `~/.config/torlink` on Linux and `%APPDATA%\torlink\Config` on Windows; `torlnk help config` prints the exact path. `TORLINK_STATE_DIR` moves it to `config/` under that folder.

```json
{
  "downloadDir": "/Users/you/Downloads/torlink",
  "trackers": ["udp://tracker.opentrackr.org:1337/announce"],
  "indexers": [
    {"name": "mine", "url": "https://host/search?q={query}", "categories": ["movies", "tv"]}
  ]
}
```

- **downloadDir** — where files land, as an absolute path (`~` is not expanded). Default: `Downloads/torlink` in your home folder.
- **trackers** — extra trackers every download gets, on top of the magnet's own.
- **indexers** — your own RSS/Atom search feeds, searched beside the built-ins (YTS, TPB, EZTV, BitTorrented, Nyaa, SubsPlease). If every built-in fails, add your own here — `torlnk help config`.

## TV shows

EZTV can only be asked for a show by its IMDb id, so torlink looks the title up on [TVMaze](https://www.tvmaze.com) first (free, no account; it sees the show's name). Data from TVMaze is licensed [CC BY-SA](https://creativecommons.org/licenses/by-sa/4.0/).

## VPN / interface binding

Bind all traffic (searches + workers) to one interface or its IPv4 — a VPN tunnel:

```sh
node dist/cli.cjs mcp --interface wg0
```

(or `TORLINK_INTERFACE=wg0`). While the interface is down, downloads pause rather than take another route — fail closed. `torlnk help network` has the details. `TORLINK_NO_UTP` and `TORLINK_NO_WEBRTC` disable uTP / WebRTC peers.

## Behaviour

- **Nothing seeds afterwards.** A worker exits the moment its download completes — uploads happen only *while* downloading (BitTorrent needs them to download at all).
- **Session-scoped.** Closing the client (stdin ends) stops the server and its downloads; ids don't survive a restart.
- **One worker per download**, up to 3 at once; partial files stay on disk and a restarted download resumes from them.
- Workers fork `dist/cli.cjs mcp-worker` — same path clients are configured with.
- Crashes land in `logs/crash.log` in torlink's data folder (`~/Library/Application Support/torlink` on macOS).

## Dev

```sh
npm run typecheck   # tsc
npm test            # vitest (unit + real-process integration tests)
npm run build       # tsup -> dist/cli.cjs
npm run dev         # run without building
```

## License

MIT — see LICENSE.
