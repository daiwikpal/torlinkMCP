import { randomBytes } from "node:crypto";
import WebTorrent, { type Torrent, type Wire } from "webtorrent";
import {
  clearBindAddress,
  setBindAddress,
  utpBindable,
  type InterfaceTable,
} from "../util/bind";
import {
  networkFromEnv,
  startInterfaceGuard,
  type NetworkOptions,
} from "./network";
import { VERSION } from "../version";

// How torlink names itself: to HTTP trackers as their user agent, and to
// peers in the extended handshake.
const CLIENT = `torlink/${VERSION}`;

// The Azureus-style peer ID every tracker and peer is given: -TK, the major
// and minor version at two digits each, then twelve random characters.
function peerId(): Uint8Array {
  const [major = 0, minor = 0] = VERSION.split(".").map((n) => Number(n) || 0);
  const two = (n: number): string => String(n % 100).padStart(2, "0");
  return Buffer.from(`-TK${two(major)}${two(minor)}-${randomBytes(9).toString("base64url")}`);
}

export interface TorrentProgress {
  progress: number;
  downloaded: number;
  total: number;
  speed: number;
  uploadSpeed: number;
  uploaded: number;
  peers: number;
  timeRemaining: number;
  name: string;
}

export interface TorrentMeta {
  name: string;
  total: number;
  files: number;
}

export interface AddHandlers {
  onMetadata?: (meta: TorrentMeta) => void;
  onDone?: () => void;
  onError?: (message: string) => void;
}

export interface EngineOptions extends NetworkOptions {
  // Test seams: where the interface guard reads the interface table, and how
  // often it looks.
  interfaces?: () => InterfaceTable;
  guardIntervalMs?: number;
}

interface Registration {
  source: string;
  dir: string;
  handlers: AddHandlers;
  announce?: string[];
}

// How long a torn-down client gets to release its sockets before the next one
// is built on the same fixed ports.
const TEARDOWN_WAIT_MS = 3000;

// How long an interface has to stay up after a drop before everything is
// re-attached. A link that bounces for a few seconds must not churn the whole
// client each time.
export const RESUME_SETTLE_MS = 3000;

export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// webtorrent announces "stopped" only after it has marked the torrent
// destroyed, and from then on its totals read as zero: whatever was uploaded
// since the last regular announce is never reported. So the stop is sent from
// here first, while the totals are live, and the library's own is kept from
// following it with the zeros.
export function announceStop(torrent: Torrent): void {
  try {
    const tracker = torrent.discovery?.tracker;
    if (!tracker) return;
    tracker.stop();
    tracker.stop = () => {};
  } catch {}
}

export class TorrentEngine {
  private client: WebTorrent | null = null;
  private torrents = new Map<string, Torrent>();
  // Everything add()ed, live torrent or not. While the bound interface is
  // down nothing is attached; when it is back, all of this is, with the
  // handlers it was added with.
  private registry = new Map<string, Registration>();
  private net: NetworkOptions;
  private readonly interfaces: (() => InterfaceTable) | undefined;
  private readonly guardIntervalMs: number | undefined;
  // False only while a configured interface is down.
  private online = true;
  private stopGuard: (() => void) | null = null;
  // Settles once every client torn down so far has released its sockets.
  private teardown: Promise<void> = Promise.resolve();
  private pendingTeardowns = 0;
  private rebuilding = false;
  private generation = 0;
  // True from a drop until the rebuild that follows it has landed.
  private wasDown = false;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: EngineOptions = {}) {
    const { interfaces, guardIntervalMs, ...net } = opts;
    this.interfaces = interfaces;
    this.guardIntervalMs = guardIntervalMs;
    this.net = { ...networkFromEnv(), ...net };
    this.applyNetwork();
  }

  private applyNetwork(): void {
    this.stopGuard?.();
    this.stopGuard = null;
    this.clearResume();
    this.wasDown = false;
    const spec = this.net.interface;
    if (!spec) {
      clearBindAddress();
      this.online = true;
      return;
    }
    // Closed until the guard's first check (synchronous, below) says otherwise.
    this.online = false;
    setBindAddress(null);
    this.stopGuard = startInterfaceGuard(spec, (address) => this.onInterface(address), {
      ...(this.guardIntervalMs !== undefined ? { intervalMs: this.guardIntervalMs } : {}),
      ...(this.interfaces ? { table: this.interfaces } : {}),
    });
  }

  private onInterface(address: string | null): void {
    if (address === null) {
      this.clearResume();
      this.wasDown = true;
      this.online = false;
      setBindAddress(null);
      this.teardownClient();
      return;
    }
    this.online = true;
    setBindAddress(address);
    if (!this.wasDown) {
      this.rebuild();
      return;
    }
    // Back after a drop: let it settle first. Anything added meanwhile waits
    // with the rest.
    this.rebuilding = true;
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      this.rebuild();
    }, RESUME_SETTLE_MS);
    this.resumeTimer.unref();
  }

  private clearResume(): void {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
  }

  // Drop the live client and every torrent on it; the registry stays. The
  // async half waits (bounded) for webtorrent to let go of the ports, so a
  // rebuild on a fixed TORLINK_PEER_PORT does not race its own predecessor.
  private teardownClient(): void {
    const client = this.client;
    this.client = null;
    for (const t of this.torrents.values()) this.drop(t);
    this.torrents.clear();
    if (!client) return;
    this.pendingTeardowns++;
    const released = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, TEARDOWN_WAIT_MS);
      timer.unref();
      try {
        client.destroy(() => {
          clearTimeout(timer);
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    this.teardown = Promise.all([this.teardown, released.then(() => void this.pendingTeardowns--)]).then(
      () => {},
    );
  }

  // Re-attach every registration on a fresh client: right away when nothing is
  // still letting go of its sockets, otherwise once the last teardown lands.
  // A newer rebuild (or close) supersedes one still waiting.
  private rebuild(): void {
    if (this.pendingTeardowns === 0) {
      this.rebuilding = false;
      this.attachAll();
      return;
    }
    const gen = ++this.generation;
    this.rebuilding = true;
    void this.teardown.then(() => {
      if (gen !== this.generation) return;
      this.rebuilding = false;
      this.attachAll();
    });
  }

  private attachAll(): void {
    if (!this.online) return;
    this.wasDown = false;
    for (const [id, reg] of this.registry) this.attach(id, reg);
  }

  private ensureClient(): WebTorrent {
    if (!this.client) {
      // On macOS, mDNSResponder occupies UDP port 5350 — the NAT-PMP
      // client port. Binding it fails asynchronously with EADDRINUSE,
      // and since the PMP client is a raw EventEmitter with no error
      // listener, the error surfaces as an uncaughtException that kills
      // the app the moment a download starts. NAT-PMP can never succeed
      // on macOS because the port is permanently taken, so disable it
      // and let UPnP handle NAT traversal instead.
      //
      // TORLINK_NO_UTP turns uTP off. It stays on by default, the way every
      // major client ships it. Up to webtorrent 2.8.5, lib/torrent.js dialed
      // every outgoing uTP peer through the module-level `UTP.connect`, which
      // bound a fresh UDP socket (plus a 20 ms utp-native timer) per peer, and
      // a peer destroyed while still in the dial queue was dialed anyway with
      // nothing left to close it. Sockets then grew with peer churn until the
      // port pool or buffer space ran out (WSAENOBUFS, #185), or a 10-day
      // long-lived process sat on ~1000 dead sockets with no torrents at all (#205).
      // webtorrent 3 (webtorrent/webtorrent#3019) dials over the one listening
      // uTP socket instead, which is why the dependency is on 3.x. The opt-out
      // stays for anyone who wants TCP-only peers.
      //
      // LSD is off for everyone. It multicasts a torrent's info hash on the
      // local network the moment it starts, and webtorrent runs it for private
      // torrents as well, whose peers are the tracker's alone to give (BEP 27);
      // there is no switch for one torrent.
      //
      // Bound to an interface (#164), anything that would talk through another
      // one stays off: UPnP and NAT-PMP map ports on whatever gateway the
      // default route has, and would fight the mapping the interface's owner
      // keeps alive; WebRTC gathers ICE candidates from every interface in
      // native code the bind shim cannot reach. The uTP socket is bound
      // natively as well, and when that patch is unavailable uTP stays off
      // rather than open on every interface.
      const bound = this.net.interface !== undefined;
      // webtorrent 3 opens every outgoing peer with an encrypted handshake by
      // default, which plaintext-only peers (torlink 1.10 among them) refuse.
      // 1.10 never encrypted, so neither does this.
      const opts = {
        peerId: peerId(),
        userAgent: CLIENT,
        secure: 0 as const,
        lsd: false,
        ...(this.net.peerPort ? { torrentPort: this.net.peerPort } : {}),
        ...(this.net.dhtPort ? { dhtPort: this.net.dhtPort } : {}),
        ...(bound
          ? {
              natUpnp: false,
              natPmp: false,
              tracker: { wrtc: false },
              ...(utpBindable() ? {} : { utp: false }),
            }
          : {}),
        ...(process.env.TORLINK_NO_UTP ? { utp: false } : {}),
        ...(process.platform === "darwin" ? { natPmp: false } : {}),
      };
      const client = new WebTorrent(opts);
      // webtorrent raises this for a listen that failed (the fixed port is
      // taken) or uTP that would not start. The fatal kind has destroyed the
      // client under its torrents: report it through onError so the download
      // fails rather than hanging, and drop the client so the next add builds
      // a fresh one.
      client.on("error", (err: unknown) => {
        if (this.client !== client) return;
        if (client.destroyed) {
          this.client = null;
          this.torrents.clear();
          const reason = message(err);
          for (const reg of this.registry.values()) reg.handlers.onError?.(reason);
          this.registry.clear();
        }
      });
      this.client = client;
    }
    return this.client;
  }

  // `source` is a magnet URI or an info hash. `announce` supplements whatever
  // trackers are already in the source URI; webtorrent dedupes internally.
  //
  // While the bound interface is down, or a rebuild is in flight, this only
  // records the torrent; it is attached when the client is back.
  add(
    id: string,
    source: string,
    dir: string,
    handlers: AddHandlers,
    announce?: string[],
  ): void {
    const reg: Registration = {
      source,
      dir,
      handlers,
      ...(announce && announce.length > 0 ? { announce } : {}),
    };
    this.registry.set(id, reg);
    if (!this.online || this.rebuilding) return;
    // A client that will not construct throws here, on the caller's stack.
    try {
      this.ensureClient();
    } catch (e) {
      this.registry.delete(id);
      throw e;
    }
    this.attach(id, reg);
  }

  // Every torrent leaves the client through here, so its tracker always hears
  // the stop with the real totals (announceStop).
  private drop(torrent: Torrent): void {
    announceStop(torrent);
    try {
      torrent.destroy();
    } catch {}
  }

  private attach(id: string, reg: Registration): void {
    const existing = this.torrents.get(id);
    if (existing) {
      this.torrents.delete(id);
      this.drop(existing);
    }

    let torrent: Torrent;
    try {
      // From a rebuild this runs on the guard's timer, so a client that will
      // not construct is an error on this torrent, never an uncaught exception.
      const client = this.ensureClient();
      torrent = client.add(reg.source, {
        path: reg.dir,
        ...(reg.announce ? { announce: reg.announce } : {}),
      });
    } catch (e) {
      this.registry.delete(id);
      reg.handlers.onError?.(message(e));
      return;
    }
    this.torrents.set(id, torrent);

    const handlers = reg.handlers;
    // Before the extended handshake goes out, which is where a peer's client
    // list reads the name from.
    torrent.on("wire", (wire: Wire) => {
      wire.extendedHandshake.v = CLIENT;
    });
    torrent.on("metadata", () => {
      handlers.onMetadata?.({
        name: torrent.name,
        total: torrent.length,
        files: torrent.files?.length ?? 0,
      });
    });
    torrent.on("done", () => {
      handlers.onDone?.();
    });
    torrent.on("error", (err: unknown) => {
      handlers.onError?.(message(err));
      // A reconnect must not quietly bring it back.
      if (this.registry.get(id) === reg) this.registry.delete(id);
      if (this.torrents.get(id) === torrent) this.torrents.delete(id);
      this.drop(torrent);
    });
  }

  // A torrent's file paths relative to its download dir, top-level folder
  // included; empty before metadata arrives or once the torrent is gone.
  filePaths(id: string): string[] {
    return (this.torrents.get(id)?.files ?? []).map((file) => file.path);
  }

  stats(id: string): TorrentProgress | null {
    const t = this.torrents.get(id);
    if (!t) return null;

    let progress = 0;
    let downloaded = 0;
    let total = 0;
    let speed = 0;
    let uploadSpeed = 0;
    let uploaded = 0;
    let peers = 0;
    let timeRemaining = Infinity;
    let name = "";

    try {
      progress = t.progress || 0;
      downloaded = t.downloaded || 0;
      total = t.length || 0;
      speed = t.downloadSpeed || 0;
      uploadSpeed = t.uploadSpeed || 0;
      uploaded = t.uploaded || 0;
      peers = t.numPeers || 0;
      timeRemaining = typeof t.timeRemaining === "number" && !isNaN(t.timeRemaining) ? t.timeRemaining : Infinity;
      name = t.name || "";
    } catch {
      // Every stat is read inside this try on purpose: webtorrent getters can
      // throw before metadata parses and on a torrent in an error state, and
      // stats() runs from the poll interval, where an escaping throw is an
      // uncaught exception. Partial numbers beat a dead poller.
    }

    return {
      progress,
      downloaded,
      total,
      speed,
      uploadSpeed,
      uploaded,
      peers,
      timeRemaining,
      name,
    };
  }

  // Resolves once every client is gone, earlier teardowns included. A worker's
  // whole job is one torrent, so it can afford to see the client really let go
  // before exiting.
  async close(): Promise<void> {
    await this.teardown;
    this.generation++;
    this.stopGuard?.();
    this.stopGuard = null;
    this.clearResume();
    // The stops go out now, while the totals are live.
    for (const t of this.torrents.values()) this.drop(t);
    this.registry.clear();
    this.torrents.clear();
    const client = this.client;
    this.client = null;
    if (!client) return;
    await new Promise<void>((resolve) => {
      try {
        client.destroy(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
