import { describe, expect, test } from "vitest";
import { clipReason, decodeCloseBody, decodeFrame, encodeCloseBody, encodeFrame, OP } from "../src/frames.js";
import {
  hopAddress,
  isLoopbackHost,
  isTokenChars,
  matchesDigest,
  normalizeIp,
  resolveClientIp,
  sha256,
  trustedProxyMatcher,
} from "../src/security.js";

describe("client IP resolution", () => {
  const trusted = trustedProxyMatcher(["10.0.0.0/8", "192.168.1.1", "fd00::/8"]);

  test("X-Forwarded-For is ignored from untrusted peers", () => {
    expect(resolveClientIp("203.0.113.9", "1.2.3.4", trusted)).toBe("203.0.113.9");
    expect(resolveClientIp("::ffff:203.0.113.9", undefined, trusted)).toBe("203.0.113.9");
    expect(resolveClientIp(undefined, undefined, trusted)).toBe("unknown");
  });

  test("X-Forwarded-For hops lose the port and brackets some proxies add", () => {
    expect(hopAddress("[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(hopAddress("[2001:db8::1]")).toBe("2001:db8::1");
    expect(hopAddress(" 203.0.113.9:8080 ")).toBe("203.0.113.9");
    expect(hopAddress("2001:db8::1")).toBe("2001:db8::1"); // bare IPv6: its colons are not a port
    expect(hopAddress("[::ffff:203.0.113.9]:1")).toBe("203.0.113.9");
    expect(resolveClientIp("10.1.2.3", "203.0.113.9:5000", trusted)).toBe("203.0.113.9");
    expect(resolveClientIp("10.1.2.3", "[2001:db8::7]:443, 10.0.0.2:80", trusted)).toBe("2001:db8::7");
    expect(resolveClientIp("10.1.2.3", "1.2.3.4, [fd00::1]:443", trusted)).toBe("1.2.3.4"); // trusted hop skipped
  });

  test("from a trusted proxy, the rightmost untrusted hop is the client (a client cannot pick its IP)", () => {
    expect(resolveClientIp("10.1.2.3", "1.2.3.4", trusted)).toBe("1.2.3.4");
    expect(resolveClientIp("10.1.2.3", "6.6.6.6, 1.2.3.4", trusted)).toBe("1.2.3.4");
    expect(resolveClientIp("10.1.2.3", "6.6.6.6, 1.2.3.4, 10.9.9.9", trusted)).toBe("1.2.3.4");
    expect(resolveClientIp("10.1.2.3", ["6.6.6.6", "1.2.3.4"], trusted)).toBe("1.2.3.4");
    expect(resolveClientIp("10.1.2.3", "10.0.0.5, 192.168.1.1", trusted)).toBe("10.0.0.5");
    expect(resolveClientIp("10.1.2.3", "garbage", trusted)).toBe("10.1.2.3");
    expect(resolveClientIp("10.1.2.3", "", trusted)).toBe("10.1.2.3");
    expect(resolveClientIp("fd00::1", "2001:db8::1", trusted)).toBe("2001:db8::1");
  });

  test("invalid trusted proxy entries are config errors", () => {
    expect(() => trustedProxyMatcher(["nope"])).toThrow(expect.objectContaining({ code: "relay.invalid_config" }));
    expect(() => trustedProxyMatcher(["10.0.0.0/33"])).toThrow(/prefix/);
    expect(() => trustedProxyMatcher(["10.0.0.0/x"])).toThrow(/prefix/);
    expect(trustedProxyMatcher([])("not-an-ip")).toBe(false);
  });

  test("loopback and ip helpers", () => {
    expect(normalizeIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeIp("::ffff:abcd")).toBe("::ffff:abcd");
    for (const h of ["localhost", "127.0.0.1", "::1", "[::1]", "LOCALHOST"]) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["0.0.0.0", "::", "example.com", "10.0.0.1"]) expect(isLoopbackHost(h)).toBe(false);
  });
});

describe("secrets", () => {
  test("constant-time digest match visits every entry", () => {
    const digests = ["first-token-000000", "second-token-00000"].map(sha256);
    expect(matchesDigest("second-token-00000", digests)).toBe(true);
    expect(matchesDigest("first-token-000000", digests)).toBe(true);
    expect(matchesDigest("third", digests)).toBe(false);
    expect(matchesDigest("x", [])).toBe(false);
  });

  test("RFC 7230 token characters", () => {
    expect(isTokenChars("abcXYZ019!#$%&'*+-.^_`|~")).toBe(true);
    for (const bad of ["", "a b", "a,b", "a/b", 'a"b', "é", "a=b"]) expect(isTokenChars(bad)).toBe(false);
  });
});

describe("frames (wire 6.1)", () => {
  test("op || conn (BE) || body round trip", () => {
    const frame = encodeFrame(OP.data, 0x01020304, Buffer.from("hi"));
    expect([...frame]).toEqual([0x11, 1, 2, 3, 4, 0x68, 0x69]);
    expect(decodeFrame(frame)).toEqual({ op: 0x11, conn: 0x01020304, body: Buffer.from("hi") });
    expect(decodeFrame(encodeFrame(OP.open, 0xffffffff, new Uint8Array()))).toMatchObject({ conn: 0xffffffff });
    expect(decodeFrame(Buffer.from([0x11, 0, 0, 0]))).toBeUndefined();
  });

  test("close body: 2-byte code then UTF-8 reason", () => {
    expect([...encodeCloseBody(4100, "x")]).toEqual([0x10, 0x04, 0x78]);
    expect(decodeCloseBody(encodeCloseBody(1000))).toEqual({ code: 1000, reason: "" });
    expect(decodeCloseBody(Buffer.from([1]))).toBeUndefined();
    expect(decodeCloseBody(Buffer.from([0x03, 0xe8, 0xff]))).toEqual({ code: 1000, reason: "" });
  });

  test("close reasons are clipped to 123 bytes on a code point boundary", () => {
    expect(clipReason("short")).toBe("short");
    const clipped = clipReason("€".repeat(100));
    expect(Buffer.byteLength(clipped)).toBe(123);
    expect(clipped).toBe("€".repeat(41));
  });
});
