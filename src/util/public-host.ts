// Keeps hosts an account typed in (IMAP servers, feed URLs) from pointing this server at itself or its LAN.
// `isPublicName`/`mayBePublicHost` judge the text for a form error; only `publicAddress` is the boundary,
// because any name can resolve anywhere: a caller must connect to the address it returns, not to the name.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/** Special-purpose IPv4 (IANA registry): this-network, private, CGNAT, loopback, link-local and metadata, test nets, multicast, reserved. */
const V4_REFUSED: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
/** Inside global unicast, but not a plain destination: Teredo and other protocol ranges, documentation, 6to4 (embeds an IPv4). */
const V6_REFUSED: [string, number][] = [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]];

const refused4 = new BlockList();
const refused6 = new BlockList();
const global6 = new BlockList();
for (const [net, prefix] of V4_REFUSED) refused4.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of V6_REFUSED) refused6.addSubnet(net, prefix, "ipv6");
// Everything outside 2000::/3 is refused by omission: loopback, link-local, unique-local, IPv4-mapped, NAT64, multicast.
global6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !refused4.check(ip, "ipv4");
  return family === 6 && global6.check(ip, "ipv6") && !refused6.check(ip, "ipv6");
}

/** `localhost.` is the same host as `localhost`. */
const bare = (host: string) => host.trim().toLowerCase().replace(/\.+$/, "");

/** A dotted DNS name (never an IP literal) outside the names reserved for local use. Says nothing about where it resolves. */
export function isPublicName(host: string): boolean {
  const name = bare(host);
  return name.includes(".") && !isIP(name) && !/(^|\.)(localhost|local|internal)$/.test(name);
}

/** `isPublicName`, or a public IP literal. */
export function mayBePublicHost(host: string): boolean {
  return isPublicName(host) || isPublicAddress(bare(host));
}

type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;
const resolveAll: Resolve = (host) => lookup(host, { all: true });

/**
 * Resolves `host` and returns the one address to connect to, IPv4 first. Throws when any of its addresses is not
 * public; the message leaves the address out, so it cannot be used to read internal DNS. Call it for every connection.
 */
export async function publicAddress(host: string, resolve: Resolve = resolveAll): Promise<string> {
  const addresses = await resolve(host);
  const chosen = addresses.find((a) => a.family === 4) ?? addresses[0];
  if (!chosen || !addresses.every((a) => isPublicAddress(a.address))) throw new Error(`${host} is not a public server address`);
  return chosen.address;
}
