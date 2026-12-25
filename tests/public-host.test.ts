// src/util/public-host.ts: an account may name any IMAP host, so nothing it types or its DNS answers
// may make this server connect to itself, the LAN or a metadata service.
import { describe, expect, test } from "bun:test";
import type { EmailAccount } from "../src/config/email-accounts";
import { isPublicAddress, isPublicName, mayBePublicHost, publicAddress } from "../src/util/public-host";
// A query suffix, because other test files replace the plain module with a fake.
const { openImap } = await import("../src/ingest/imap-client?public-host-test") as typeof import("../src/ingest/imap-client");

const answers = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

describe("isPublicAddress", () => {
  test("refuses every range that is not a plain internet destination", () => {
    for (const ip of [
      "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.8.8.8", "169.254.169.254", "172.16.0.1", "172.31.255.255",
      "192.168.10.85", "192.0.2.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "fe80::1", "fe80::1%eth0", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:9.9.9.9", "64:ff9b::7f00:1",
      "2001::1", "2001:db8::1", "2002:7f00:1::", "", "example.com",
    ]) expect(isPublicAddress(ip), ip).toBe(false);
  });

  test("accepts public ones, right up to the edges of the private ranges", () => {
    for (const ip of ["9.9.9.9", "11.0.0.1", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "192.167.1.1", "2a00:1450:400c:c0d::6d", "2001:4860:4860::8888"]) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
  });
});

test("a name must be dotted and outside the local suffixes; only mayBePublicHost also takes a public IP", () => {
  for (const host of ["localhost", "LOCALHOST.", "app.localhost", "nas.local", "metadata.internal.", "mail", ""]) {
    expect(isPublicName(host), host).toBe(false);
    expect(mayBePublicHost(host), host).toBe(false);
  }
  expect(isPublicName("imap.example.com.")).toBe(true);
  expect(isPublicName("mylocal.example")).toBe(true);
  expect([isPublicName("9.9.9.9"), mayBePublicHost("9.9.9.9"), mayBePublicHost("192.168.1.1.")]).toEqual([false, true, false]);
});

describe("publicAddress", () => {
  test("returns one address to connect to, IPv4 first", async () => {
    expect(await publicAddress("imap.example.com", answers("2a00::1", "9.9.9.9", "9.9.9.10"))).toBe("9.9.9.9");
    expect(await publicAddress("imap.example.com", answers("2a00::1"))).toBe("2a00::1");
  });

  test("refuses a public name with any non-public answer, or none, without saying which address it was", async () => {
    for (const ips of [["192.168.10.85"], ["9.9.9.9", "127.0.0.1"], ["9.9.9.9", "::1"], []]) {
      await expect(publicAddress("rebind.example.com", answers(...ips))).rejects.toThrow(/^rebind\.example\.com is not a public server address$/);
    }
  });

  test("the system resolver's short forms of loopback are caught after resolving", async () => {
    for (const host of ["127.1", "2130706433", "0x7f.1", "localhost"]) await expect(publicAddress(host)).rejects.toThrow();
  });
});

test("openImap refuses a loopback mailbox instead of connecting to it", async () => {
  let connections = 0;
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() { connections++; }, data() {} } });
  const account: EmailAccount = { label: "x", host: "127.0.0.1", user: "u", password: "p", folder: "INBOX", kind: "personal", customInstructions: null };
  try {
    await expect(openImap(account)).rejects.toThrow("is not a public server address");
    expect(connections).toBe(0);
  } finally {
    server.stop(true);
  }
});
