import { describe, expect, test } from "bun:test";
import { isTrustedProxy, parseTrustedProxies, resolveClientIp, type RequestServer } from "./clientIp";

const server: RequestServer = { requestIP: () => ({ address: "172.18.0.2" }) };
const proxies = parseTrustedProxies("172.18.0.0/24, 10.0.0.0/8, 2001:db8::/32");

function request(forwardedFor?: string): Request {
  return new Request("http://localhost/api/search", {
    headers: forwardedFor === undefined ? {} : { "X-Forwarded-For": forwardedFor },
  });
}

describe("client IP resolution", () => {
  test("parses exact and CIDR proxy entries and ignores malformed configuration", () => {
    expect(parseTrustedProxies("127.0.0.1,10.0.0.0/8,bad,10.0.0.0/99")).toEqual([
      { address: "127.0.0.1", prefix: 32 },
      { address: "10.0.0.0", prefix: 8 },
    ]);
    expect(isTrustedProxy("10.2.3.4", proxies)).toBe(true);
    expect(isTrustedProxy("11.2.3.4", proxies)).toBe(false);
    expect(isTrustedProxy("2001:db8::1", proxies)).toBe(true);
    expect(isTrustedProxy("2001:db9::1", proxies)).toBe(false);
    expect(isTrustedProxy("::ffff:10.2.3.4", proxies)).toBe(true);
  });

  test("ignores forwarded headers unless the direct peer is trusted", () => {
    expect(resolveClientIp(request("203.0.113.7"), server, proxies)).toBe("203.0.113.7");
    expect(resolveClientIp(request("203.0.113.7"), server, [])).toBe("172.18.0.2");
    expect(resolveClientIp(request("203.0.113.7"), server, parseTrustedProxies("10.0.0.1"))).toBe(
      "172.18.0.2"
    );
  });

  test("walks from the trusted socket to the first untrusted client", () => {
    expect(
      resolveClientIp(request("203.0.113.7, 198.51.100.4, 172.18.0.3"), server, proxies)
    ).toBe("198.51.100.4");
    expect(resolveClientIp(request("203.0.113.8, 172.18.0.3"), server, proxies)).toBe(
      "203.0.113.8"
    );
  });

  test("fails closed to the socket address for malformed or excessive chains", () => {
    expect(resolveClientIp(request("203.0.113.7, garbage"), server, proxies)).toBe("172.18.0.2");
    expect(resolveClientIp(request(Array(33).fill("203.0.113.7").join(", ")), server, proxies)).toBe(
      "172.18.0.2"
    );
    expect(resolveClientIp(request(), server, proxies)).toBe("172.18.0.2");
  });
});
