import { configFile } from "../config/paths";

// `torlnk --help` is one screen: commands and what they are, each a label and
// a fragment in two columns, with nothing to read through. What needs more
// room is a topic, opened with `torlnk help <topic>`. Every page keeps to the
// same two columns and to 80 columns wide.
export const HELP_TEXT = `torlink, a BitTorrent MCP server

usage
  torlnk mcp               run the MCP server on stdio, for agent clients
                           (Claude Desktop, Claude Code); one stdio session
                           per client
  torlnk --version         print the version
  torlnk help <topic>      mcp, network or config in detail

flags
  --interface <name|ip>    mcp: bind every connection to one interface (a VPN)

more
  torlnk help mcp          the server and its tools
  torlnk help network      binding to a VPN or interface
  torlnk help config       downloadDir, trackers, your own indexers
`;

export const HELP_TOPICS = {
  mcp: `torlnk mcp

  an MCP server on stdio, for agent clients like Claude Desktop and Claude
  Code; point the client at this command (see the README for the exact config)

tools
  search_media             find a release; says whether to download or ask
  start_download           begin a download (a task where the client has them)
  get_download             status, and the file paths once it finishes
  cancel_download          stop it, keeping partial files

behaviour
  workers                  each download runs in a child process that exits
                           when done; nothing seeds, nothing uses the network
                           while idle
  session                  closing the client stops the downloads; ids do not
                           survive a restart

flags
  --interface <name|ip>    bind the searches and workers to one interface:
                           torlnk help network
`,
  network: `network, binding to a VPN or interface

flag and environment
  --interface <name|ip>    bind every peer, tracker, DHT and search socket to
                           one interface (wg0, tun0, NordLynx, utun4) or its
                           IPv4 address
  environment              TORLINK_INTERFACE; the flag wins. TORLINK_PEER_PORT
                           and TORLINK_DHT_PORT set fixed listen ports

bound to an interface
  it drops                 downloads pause instead of taking another route,
                           and resume on their own when it is back, on its
                           new address if that changed
  stays off                UPnP, NAT-PMP and WebRTC peers: whoever owns the
                           interface's gateway owns the port map
  not bound                DNS lookups (the OS resolver)
  IPv6                     no, IPv4 only
  Linux, macOS             sets the source address, so use a VPN that routes
                           all traffic (a full tunnel, the usual default)
  Windows                  also pins the exit interface
  loopback indexers        one of yours at 127.0.0.1 or localhost is reached
                           directly while the interface is up; nothing sent
                           there leaves this machine
`,
  config: `config, torlink's config file

  ${configFile}
  edits                    apply on the next start
  "downloadDir": "<dir>"   where finished files land (~/Downloads/torlink)
  "trackers": [...]        extra trackers every download gets, on top of the
                           magnet's own
  "indexers": [...]        your own search feeds, beside the built-in sources

indexers
  {"indexers": [{"name": "mine", "url": "https://host/search?q={query}",
                 "categories": ["movies", "tv"]}]}
  name                     the tag its results carry
  url                      any address that answers a search with an RSS or
                           Atom feed; {query} becomes what you searched for,
                           and the rest (a key, a category filter) is sent as
                           written
  categories               which kinds it feeds ("movies", "tv", "anime")
  a row needs              a magnet link, its .torrent file (an enclosure, or a
                           link ending in .torrent) or an info hash
`,
} as const;

export type HelpTopic = keyof typeof HELP_TOPICS;

export function helpText(topic?: HelpTopic): string {
  return topic ? HELP_TOPICS[topic] : HELP_TEXT;
}
