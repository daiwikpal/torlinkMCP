import { afterEach, describe, expect, it, vi } from "vitest";
import type { InterfaceTable } from "../util/bind";
import {
  networkFromEnv,
  startInterfaceGuard,
} from "./network";

function table(entries: Record<string, string | null>): InterfaceTable {
  const t: InterfaceTable = {};
  for (const [name, address] of Object.entries(entries)) {
    t[name] = address
      ? [{ address, netmask: "255.255.255.0", family: "IPv4", mac: "0", internal: false, cidr: `${address}/24` }]
      : [{ address: "fd00::1", netmask: "ffff::", family: "IPv6", mac: "0", internal: false, cidr: "fd00::1/64", scopeid: 0 }];
  }
  return t;
}

describe("networkFromEnv", () => {
  it("reads the three variables and ignores what it cannot use", () => {
    expect(networkFromEnv({ TORLINK_INTERFACE: " wg0 ", TORLINK_PEER_PORT: "51413", TORLINK_DHT_PORT: "6881" })).toEqual({
      interface: "wg0",
      peerPort: 51413,
      dhtPort: 6881,
    });
    expect(networkFromEnv({ TORLINK_INTERFACE: "", TORLINK_PEER_PORT: "abc", TORLINK_DHT_PORT: "70000" })).toEqual({});
    expect(networkFromEnv({})).toEqual({});
  });
  it("drops a DHT port equal to the peer port: uTP already holds that UDP port", () => {
    expect(networkFromEnv({ TORLINK_PEER_PORT: "51413", TORLINK_DHT_PORT: "51413" })).toEqual({ peerPort: 51413 });
  });
});

describe("startInterfaceGuard", () => {
  afterEach(() => vi.useRealTimers());

  it("reports the first state at once, then every change, and a new address as down then up", async () => {
    vi.useFakeTimers();
    let current = table({ eth0: "192.168.1.2", wg0: "10.2.0.2" });
    const seen: (string | null)[] = [];
    const stop = startInterfaceGuard("wg0", (address) => seen.push(address), { intervalMs: 100, table: () => current });
    expect(seen).toEqual(["10.2.0.2"]);

    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toEqual(["10.2.0.2"]);

    current = table({ eth0: "192.168.1.2", wg0: "10.2.0.9" });
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toEqual(["10.2.0.2", null, "10.2.0.9"]);

    current = table({ eth0: "192.168.1.2" });
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toEqual(["10.2.0.2", null, "10.2.0.9", null]);

    current = table({ eth0: "192.168.1.2", wg0: null });
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toEqual(["10.2.0.2", null, "10.2.0.9", null]);

    current = table({ eth0: "192.168.1.2", wg0: "10.2.0.2" });
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toEqual(["10.2.0.2", null, "10.2.0.9", null, "10.2.0.2"]);

    stop();
    current = table({});
    await vi.advanceTimersByTimeAsync(300);
    expect(seen).toHaveLength(5);
  });

  it("starts down when the interface is not there yet", () => {
    vi.useFakeTimers();
    const seen: (string | null)[] = [];
    const stop = startInterfaceGuard("wg0", (address) => seen.push(address), { intervalMs: 100, table: () => table({}) });
    expect(seen).toEqual([null]);
    stop();
  });
});
