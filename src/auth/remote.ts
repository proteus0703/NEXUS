/**
 * Optional remote access (requirement B1). Without it NEXUS answers on the computer it runs on and nowhere else.
 *
 * Two ways in, both HTTPS, and neither needs a domain name, a particular service or anything installed on the remote device:
 *  - an HTTPS reverse proxy or tunnel on the host forwards to NEXUS on loopback;
 *  - NEXUS itself serves HTTPS on an address of this computer, with a certificate the owner supplies.
 *
 * The trusted proxy contract. A proxy is trusted only where the owner chose it (--remote-url without --remote-listen) and it
 * connects from this computer. On every request it sends exactly `X-Forwarded-Proto: https`, and it adds the address of
 * whoever connected to it at the end of `X-Forwarded-For`. Missing or unreadable, neither is assumed.
 *
 * Reaching NEXUS from a public internet address is refused unless the owner switched that on. NEXUS can see that only from
 * the address a connection, or a proxy's forwarding header, says it came from.
 */
import { X509Certificate } from "node:crypto";
import { BlockList, isIP, isIPv4, isIPv6 } from "node:net";
import { NexusError } from "../errors.ts";

export interface RemoteOptions {
  /** The address the remote browser uses, such as https://nexus.example:8443. */
  url: string;
  /** Direct HTTPS only: the address of this computer to listen on, "ip" or "ip:port"; the certificate and its key. */
  listen?: string;
  cert?: Buffer | string;
  key?: Buffer | string;
  /** The owner's explicit leave to be reached from public internet addresses. */
  public?: boolean;
}

export interface RemoteAccess {
  origin: string;
  /** host[:port] as a browser sends it in the Host header. */
  host: string;
  direct: { address: string; port: number; cert: Buffer | string; key: Buffer | string } | null;
  public: boolean;
}

const PRIVATE = new BlockList();
for (const [net, bits] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["169.254.0.0", 16]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

/** A loopback, private-network, carrier-grade NAT (as VPNs such as Tailscale use) or link-local address. */
export function isPrivateAddress(address: string): boolean {
  const plain = address.replace(/%.*$/, "").replace(/^::ffff:(?=\d+\.)/i, "");
  if (isIPv4(plain)) return PRIVATE.check(plain, "ipv4");
  return isIPv6(plain) && PRIVATE.check(plain, "ipv6");
}

const bad = (message: string): NexusError => new NexusError("REMOTE_ACCESS_REFUSED", `remote access was not set up: ${message}`);

/** Checks what was asked for before anything listens. */
export function remoteAccess(o: RemoteOptions, now = Date.now()): RemoteAccess {
  let url: URL;
  try { url = new URL(o.url); } catch { throw bad("the remote address is not a URL, such as https://192.168.1.20:8443"); }
  if (url.protocol !== "https:") throw bad("the remote address must be https: sign-in and controls are never sent unprotected");
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw bad("the remote address is a scheme, a host and a port only");
  const open = o.public === true;
  const base = { origin: url.origin, host: url.host.toLowerCase(), public: open };
  if (o.listen === undefined && o.cert === undefined && o.key === undefined) return { ...base, direct: null };
  if (o.listen === undefined || o.cert === undefined || o.key === undefined) throw bad("direct HTTPS needs the listening address, the certificate and its key together");
  const found = /^\[([^\]]+)\](?::(\d+))?$/.exec(o.listen) ?? (isIPv6(o.listen) ? [o.listen, o.listen] : /^([^:]+)(?::(\d+))?$/.exec(o.listen));
  const address = found?.[1] ?? "";
  if (!isIP(address)) throw bad("the listening address must be an IP address of this computer, with an optional port");
  const port = found?.[2] !== undefined ? Number(found[2]) : Number(url.port || 443);
  if (port > 65535) throw bad("the port is not a port number");
  const everywhere = address === "0.0.0.0" || address === "::";
  if (!open && (everywhere || !isPrivateAddress(address))) {
    throw bad(`listening on ${address} can expose NEXUS to the public internet. Name a private or VPN address of this computer, or allow it with --remote-public`);
  }
  let cert: X509Certificate;
  try { cert = new X509Certificate(o.cert); } catch { throw bad("the certificate cannot be read as a PEM certificate"); }
  if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) throw bad(`the certificate is valid from ${cert.validFrom} to ${cert.validTo}, not now`);
  const name = url.hostname.replace(/^\[|\]$/g, "");
  if ((isIP(name) ? cert.checkIP(name) : cert.checkHost(name)) === undefined) throw bad(`the certificate is not for ${name}`);
  return { ...base, direct: { address, port, cert: o.cert, key: o.key } };
}

export interface ClassifiedRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  socket?: { localPort?: number; remoteAddress?: string };
  /** Set by the server for a request that arrived on its own HTTPS listener. */
  direct?: boolean;
}
export type Classified = { ok: true; remote: boolean; origin: string } | { ok: false; code: string; message: string };

/** Any of these says something stands between the browser and NEXUS. */
const FORWARDING = [
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-forwarded-server", "forwarded", "x-real-ip", "via",
  "cf-connecting-ip", "true-client-ip", "tailscale-user-login", "tailscale-funnel-request",
];
const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v.join(",") : v ?? "");

/** An address as a proxy writes it, without brackets or port. */
const bare = (a: string): string => a.trim().replace(/^\[([^\]]+)\](?::\d+)?$/, "$1").replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, "$1");

/**
 * Whether what a trusted proxy sent shows the request came from private addresses only. Only X-Forwarded-For can show it,
 * and only when every entry is a readable private address: a client can write entries of its own but cannot remove the one
 * the proxy adds. Other forwarding headers can only give a reason to refuse.
 */
function fromPrivate(headers: ClassifiedRequest["headers"]): boolean {
  if (headers["x-forwarded-for"] === undefined) return false;
  const listed = one(headers["x-forwarded-for"]).split(",").map(bare);
  const others = [
    ...(headers["x-real-ip"] === undefined ? [] : [bare(one(headers["x-real-ip"]))]),
    ...[...one(headers.forwarded).matchAll(/for="?(\[[^\]]+\](?::\d+)?|[^;,"]+)/gi)].map((m) => bare(m[1]!)),
  ];
  return [...listed, ...others].every((a) => isIP(a.replace(/%.*$/, "")) !== 0 && isPrivateAddress(a));
}

/**
 * Whether a request is the host's own or a remote one, and whether it may be heard at all. A request is the host's own only
 * when it names this computer's loopback and nothing says it was forwarded; everything else is remote or refused.
 */
export function classify(req: ClassifiedRequest, remote: RemoteAccess | null): Classified {
  const host = one(req.headers.host).toLowerCase();
  const port = req.socket?.localPort;
  const loopback = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  // A browser that names the remote address as its origin is a remote one, whatever a proxy made of the Host header.
  const forwarded = FORWARDING.some((h) => req.headers[h] !== undefined) || (remote !== null && one(req.headers.origin).toLowerCase() === remote.origin);
  const refused = (code: string, message: string): Classified => ({ ok: false, code, message });
  if (!req.direct && loopback && !forwarded) return { ok: true, remote: false, origin: `http://${host}` };
  if (!remote) return refused("HOST_REFUSED", "the Host header must be this server on loopback");
  if (host !== remote.host && !(forwarded && loopback && !req.direct)) return refused("HOST_REFUSED", "the Host header is not the remote address NEXUS was given");
  // On NEXUS's own listener the connection itself is the evidence: it is TLS, and it has an address. Headers are not read.
  if (!req.direct) {
    const peer = (req.socket?.remoteAddress ?? "").replace(/^::ffff:/i, "");
    if (remote.direct !== null || !(peer === "::1" || /^127\./.test(peer))) return refused("UNTRUSTED_PROXY", "forwarded requests are taken only from the proxy on this computer that NEXUS was set up with");
    if (one(req.headers["x-forwarded-proto"]).trim().toLowerCase() !== "https") return refused("INSECURE_TRANSPORT", "remote access is over HTTPS only: the proxy must send X-Forwarded-Proto: https");
  }
  if (!remote.public) {
    const known = req.direct ? isPrivateAddress(req.socket?.remoteAddress ?? "") : fromPrivate(req.headers) && req.headers["tailscale-funnel-request"] === undefined;
    if (!known) return refused("PUBLIC_REFUSED", "NEXUS was not allowed to be reached from the public internet (--remote-public), and the request is not shown to come from a private address");
  }
  return { ok: true, remote: true, origin: remote.origin };
}
