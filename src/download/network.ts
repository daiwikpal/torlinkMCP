// Network options the engine reads: which interface peer traffic is bound to,
// and which ports the client listens on.

import os from "node:os";
import {
  resolveInterface,
  setBindAddress,
  type InterfaceTable,
} from "../util/bind";

export interface NetworkOptions {
  // Interface name (wg0, tun0, NordLynx, utun4) or IPv4 literal every peer,
  // tracker, DHT and search socket is bound to. Unset: unbound, as always.
  interface?: string;
  // Fixed TCP + uTP listen port (webtorrent's torrentPort): the one to forward.
  peerPort?: number;
  // Fixed DHT UDP port. Never the peer port: uTP already holds its UDP side.
  dhtPort?: number;
}

function validPort(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535;
}

function portFromEnv(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const n = Number(raw);
  return validPort(n) ? n : undefined;
}

// Bad values are ignored.
export function networkFromEnv(env: NodeJS.ProcessEnv = process.env): NetworkOptions {
  const iface = env.TORLINK_INTERFACE?.trim();
  const peerPort = portFromEnv(env.TORLINK_PEER_PORT);
  const dhtPort = portFromEnv(env.TORLINK_DHT_PORT);
  return {
    ...(iface ? { interface: iface } : {}),
    ...(peerPort ? { peerPort } : {}),
    ...(dhtPort && dhtPort !== peerPort ? { dhtPort } : {}),
  };
}

// Bind (or fail closed) from the first moment, before anything can open a
// socket; the engine's guard takes over from here.
export function armInterface(spec: string): void {
  setBindAddress(resolveInterface(spec)?.address ?? null);
}

export const GUARD_POLL_MS = 2000;

export interface GuardOptions {
  intervalMs?: number;
  table?: () => InterfaceTable;
}

// Watch an interface and report its IPv4 address whenever it changes: null
// when it is gone (or has no IPv4 address). The first check runs before this
// returns. A new address is reported as down and then up, since every socket
// bound to the old one is dead either way.
export function startInterfaceGuard(
  spec: string,
  onChange: (address: string | null, table: InterfaceTable) => void,
  options: GuardOptions = {},
): () => void {
  const { intervalMs = GUARD_POLL_MS, table = os.networkInterfaces } = options;
  let last: string | null | undefined;
  const check = (): void => {
    const t = table();
    const next = resolveInterface(spec, t)?.address ?? null;
    if (next === last) return;
    if (last != null && next !== null) onChange(null, t);
    last = next;
    onChange(next, t);
  };
  check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
