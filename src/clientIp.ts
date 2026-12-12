import { isIP } from "net";

export type TrustedProxy = { address: string; prefix: number };

export interface RequestServer {
  requestIP(req: Request): { address: string } | null;
}

/** Explicit allowlist only: forwarded headers are ignored unless the socket peer is trusted. */
export function parseTrustedProxies(raw: string | undefined): TrustedProxy[] {
  if (!raw) return [];
  const proxies: TrustedProxy[] = [];
  for (const entry of raw.split(",")) {
    const value = entry.trim();
    if (!value) continue;
    const [address, prefixText, extra] = value.split("/");
    if (extra !== undefined || !isIP(address)) continue;
    if (prefixText === undefined) {
      proxies.push({ address: normalizeIp(address), prefix: isIP(address) === 6 ? 128 : 32 });
      continue;
    }
    const prefix = Number(prefixText);
    const bits = isIP(address) === 6 ? 128 : 32;
    if (!/^\d+$/.test(prefixText) || !Number.isInteger(prefix) || prefix < 0 || prefix > bits) continue;
    proxies.push({ address: normalizeIp(address), prefix });
  }
  return proxies;
}

function normalizeIp(raw: string): string {
  const value = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? mapped[1] : value;
}

function ipToBigInt(address: string): bigint {
  const version = isIP(address);
  if (version === 4) {
    return address.split(".").reduce((value, octet) => (value << 8n) | BigInt(octet), 0n);
  }
  const groups = address.split("::");
  const head = groups[0] ? groups[0].split(":") : [];
  const tail = groups[1] ? groups[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return 0n;
  return [...head, ...Array<string>(missing).fill("0"), ...tail].reduce(
    (value, group) => (value << 16n) | BigInt(`0x${group}`),
    0n
  );
}

export function isTrustedProxy(address: string, proxies: readonly TrustedProxy[]): boolean {
  const normalized = normalizeIp(address);
  const version = isIP(normalized);
  if (!version) return false;
  const value = ipToBigInt(normalized);
  return proxies.some((proxy) => {
    const proxyVersion = isIP(proxy.address);
    if (proxyVersion !== version) return false;
    const bits = version === 6 ? 128 : 32;
    if (proxy.prefix === 0) return true;
    const shift = BigInt(bits - proxy.prefix);
    return (value >> shift) === (ipToBigInt(proxy.address) >> shift);
  });
}

/**
 * Walk X-Forwarded-For from the socket outward, discarding trusted proxy hops.
 * The first untrusted, valid address is the client. Malformed chains fail closed
 * to the socket address instead of allowing header-controlled rate-limit keys.
 */
export function resolveClientIp(
  req: Request,
  server: RequestServer,
  trustedProxies: readonly TrustedProxy[] = []
): string {
  const socketAddress = normalizeIp(server.requestIP(req)?.address || "unknown");
  if (!isTrustedProxy(socketAddress, trustedProxies)) return socketAddress;

  const forwarded = req.headers.get("x-forwarded-for");
  if (!forwarded) return socketAddress;
  const hops = forwarded.split(",").map((hop) => hop.trim());
  if (hops.length > 32) return socketAddress;

  for (let index = hops.length - 1; index >= 0; index--) {
    const hop = normalizeIp(hops[index]);
    if (!isIP(hop)) return socketAddress;
    if (!isTrustedProxy(hop, trustedProxies)) return hop;
  }
  return socketAddress;
}
