import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  createChallenge,
  decodeB64Url,
  hubIdOf,
  isCanonicalX25519,
  REGISTER_SALT,
  rawPublicKey,
  registerProof,
  relayOrigin,
  toBase32,
  verifyRegister,
  x25519PrivateKey,
} from "../src/register.js";

/**
 * The daemon's side, copied as an algorithm (not imported) from viewportai/daemon src/relay/proof.ts and
 * src/channel/crypto.ts: WebCrypto X25519, RFC 5869 HKDF built from HMAC, origin = `${protocol}//${host}`.
 */
const daemonSide = {
  subtle: () => globalThis.crypto.subtle,
  async hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
    const k = await this.subtle().importKey("raw", new Uint8Array(key), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);
    return new Uint8Array(await this.subtle().sign("HMAC", k, new Uint8Array(data)));
  },
  async hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
    const prk = await this.hmac(salt, ikm);
    const blocks: Uint8Array[] = [];
    let previous: Uint8Array = new Uint8Array(0);
    for (let i = 1; blocks.length * 32 < length; i++) {
      previous = await this.hmac(prk, Buffer.concat([previous, info, Uint8Array.of(i)]));
      blocks.push(previous);
    }
    return Buffer.concat(blocks).subarray(0, length);
  },
  origin(relayUrl: string): string {
    const url = new URL(relayUrl);
    return `${url.protocol}//${url.host}`;
  },
  async proof(daemonPrivateRaw: Uint8Array, relayKey: Uint8Array, nonce: Uint8Array, relayUrl: string) {
    const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), daemonPrivateRaw]);
    const priv = await this.subtle().importKey("pkcs8", pkcs8, { name: "X25519" }, true, ["deriveBits"]);
    const jwk = await this.subtle().exportKey("jwk", priv);
    const daemonKey = Buffer.from(jwk.x!, "base64url");
    const peer = await this.subtle().importKey("raw", new Uint8Array(relayKey), { name: "X25519" }, true, []);
    const shared = new Uint8Array(await this.subtle().deriveBits({ name: "X25519", public: peer }, priv, 256));
    const enc = new TextEncoder();
    const key = await this.hkdf(shared, enc.encode(REGISTER_SALT), enc.encode(this.origin(relayUrl)), 32);
    return { daemonKey, proof: Buffer.from(await this.hmac(key, Buffer.concat([nonce, relayKey, daemonKey]))) };
  },
};

/** Fixed vector. Keys are RFC 7748 section 6.1 (Alice = daemon, Bob = relay ephemeral). */
const VECTOR = {
  daemon_private: "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a",
  daemon_key: "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a",
  relay_ephemeral_private: "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb",
  relay_key: "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f",
  nonce: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  relay_url: "wss://Relay.Example:443/v1/daemon",
  relay_origin: "wss://relay.example",
  shared: "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742",
  key: "4a92042464566d2b14b080ccb4b1cd65fc6d569f7ca4613265497975b943abfe",
  proof: "d36b397ce02fefc99d02e5150d2576c7c5b89fc47fa2a93379f98b86134e267f",
  hub: "vpd_gagjzfqdxevewopnhfml7esacf",
};
const hex = (h: string) => Buffer.from(h, "hex");

describe("registration proof (wire 6.1)", () => {
  test("fixed vector: relay (node:crypto) and daemon (WebCrypto copy) both produce it", async () => {
    const relayPriv = x25519PrivateKey(hex(VECTOR.relay_ephemeral_private));
    expect(rawPublicKey(relayPriv).toString("hex")).toBe(VECTOR.relay_key);
    const input = {
      nonce: hex(VECTOR.nonce),
      relayKey: hex(VECTOR.relay_key),
      daemonKey: hex(VECTOR.daemon_key),
      origin: VECTOR.relay_origin,
    };
    const relaySide = registerProof(relayPriv, hex(VECTOR.daemon_key), input)!;
    expect(relaySide.toString("hex")).toBe(VECTOR.proof);

    const daemon = await daemonSide.proof(
      hex(VECTOR.daemon_private),
      hex(VECTOR.relay_key),
      hex(VECTOR.nonce),
      VECTOR.relay_url,
    );
    expect(daemon.daemonKey.toString("hex")).toBe(VECTOR.daemon_key);
    expect(daemon.proof.toString("hex")).toBe(VECTOR.proof);
    expect(relayOrigin("wss://Relay.Example:443")).toBe(daemonSide.origin(VECTOR.relay_url));
    expect(hubIdOf(hex(VECTOR.daemon_key))).toBe(VECTOR.hub);
  });

  test("a live challenge verifies a daemon-computed proof, and only for this origin", async () => {
    const challenge = createChallenge();
    const daemonPrivate = Buffer.from(
      generateKeyPairSync("x25519").privateKey.export({ format: "jwk" }).d!,
      "base64url",
    );
    const { daemonKey, proof } = await daemonSide.proof(
      daemonPrivate,
      challenge.relayKey,
      challenge.nonce,
      "wss://relay.example/v1/daemon",
    );
    const message = {
      type: "register",
      daemon_key_b64: daemonKey.toString("base64url"),
      proof_b64: proof.toString("base64url"),
      name: "laptop",
      extra_field: "ignored",
    };
    expect(verifyRegister(challenge, message, "wss://relay.example")).toEqual({
      ok: true,
      hub: hubIdOf(daemonKey),
      daemonKey,
      name: "laptop",
    });
    expect(verifyRegister(challenge, message, "wss://relay.example:8443")).toEqual({ ok: false, reason: "bad_proof" });
    expect(verifyRegister(createChallenge(), message, "wss://relay.example")).toEqual({
      ok: false,
      reason: "bad_proof",
    });
  });

  test("refuses malformed messages, non-canonical and low-order keys", () => {
    const challenge = createChallenge();
    const proof = Buffer.alloc(32).toString("base64url");
    const reg = (daemonKey: Buffer, extra: Record<string, unknown> = {}) =>
      verifyRegister(
        challenge,
        { type: "register", daemon_key_b64: daemonKey.toString("base64url"), proof_b64: proof, ...extra },
        "wss://r.example",
      );
    const bit255 = Buffer.alloc(32, 0x11);
    bit255[31] = 0x91;
    expect(reg(bit255)).toEqual({ ok: false, reason: "non_canonical_key" });
    const p = Buffer.alloc(32, 0xff);
    p[0] = 0xed;
    p[31] = 0x7f; // u = 2^255 - 19
    expect(reg(p)).toEqual({ ok: false, reason: "non_canonical_key" });
    for (const lowOrder of [
      Buffer.alloc(32),
      Buffer.from(`01${"00".repeat(31)}`, "hex"),
      hex("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"),
    ]) {
      expect(reg(lowOrder)).toEqual({ ok: false, reason: "bad_proof" });
    }
    const key = rawPublicKey(generateKeyPairSync("x25519").publicKey);
    expect(reg(key, { name: 7 })).toEqual({ ok: false, reason: "malformed" });
    expect(reg(key, { name: "x".repeat(129) })).toEqual({ ok: false, reason: "malformed" });
    expect(verifyRegister(challenge, null, "wss://r.example")).toEqual({ ok: false, reason: "malformed" });
    expect(verifyRegister(challenge, [], "wss://r.example")).toEqual({ ok: false, reason: "malformed" });
    expect(verifyRegister(challenge, { type: "hello" }, "wss://r.example")).toEqual({ ok: false, reason: "malformed" });
    expect(
      verifyRegister(challenge, { type: "register", daemon_key_b64: "AA", proof_b64: proof }, "wss://r.example"),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(
      registerProof(challenge.privateKey, Buffer.alloc(32), {
        nonce: Buffer.alloc(32),
        relayKey: key,
        daemonKey: key,
        origin: "x",
      }),
    ).toBeUndefined();
    expect(
      registerProof(challenge.privateKey, bit255, {
        nonce: Buffer.alloc(32),
        relayKey: key,
        daemonKey: key,
        origin: "x",
      }),
    ).toBeUndefined();
  });

  test("challenges are fresh: new ephemeral key and nonce every time", () => {
    const a = createChallenge();
    const b = createChallenge();
    expect(a.relayKey.equals(b.relayKey)).toBe(false);
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.nonce.byteLength).toBe(32);
    expect(JSON.parse(a.message)).toEqual({
      type: "challenge",
      relay_key_b64: a.relayKey.toString("base64url"),
      nonce_b64: a.nonce.toString("base64url"),
    });
  });
});

describe("relayOrigin (public_url)", () => {
  test.each([
    ["wss://relay.example", "wss://relay.example"],
    ["wss://Relay.EXAMPLE:443/", "wss://relay.example"],
    ["ws://127.0.0.1:80", "ws://127.0.0.1"],
    ["ws://localhost:7072", "ws://localhost:7072"],
    ["wss://relay.example:8443", "wss://relay.example:8443"],
    ["ws://[::1]:7072", "ws://[::1]:7072"],
    ["wss://bücher.example", "wss://xn--bcher-kva.example"],
  ])("%s -> %s", (input, origin) => {
    expect(relayOrigin(input)).toBe(origin);
  });

  test.each([
    "not a url",
    "https://relay.example",
    "wss://relay.example.",
    "wss://relay.example./",
    "wss://user:pw@relay.example",
    "wss://relay.example/relay",
    "wss://relay.example/v1/daemon",
    "wss://relay.example/?x=1",
    "wss://relay.example/?",
    "wss://relay.example/#a",
  ])("refuses %s", (input) => {
    expect(() => relayOrigin(input)).toThrow(expect.objectContaining({ code: "relay.invalid_config" }));
  });
});

describe("keys and ids", () => {
  test("canonical X25519 encodings", () => {
    expect(isCanonicalX25519(hex(VECTOR.daemon_key))).toBe(true);
    expect(isCanonicalX25519(Buffer.alloc(31))).toBe(false);
    const pMinus1 = Buffer.alloc(32, 0xff);
    pMinus1[0] = 0xec;
    pMinus1[31] = 0x7f;
    expect(isCanonicalX25519(pMinus1)).toBe(true);
    const almost = Buffer.alloc(32, 0xff);
    almost[0] = 0xed;
    almost[31] = 0x7f;
    almost[15] = 0xfe;
    expect(isCanonicalX25519(almost)).toBe(true);
    expect(() => hubIdOf(Buffer.alloc(32, 0xff))).toThrow(expect.objectContaining({ code: "relay.invalid_request" }));
  });

  test("hub id is vpd_ + 26 chars of lowercase base32(SHA-256(key))", () => {
    expect(toBase32(Buffer.from("foobar"))).toBe("mzxw6ytboi"); // RFC 4648 test vector, lowercase, no padding
    expect(hubIdOf(hex(VECTOR.daemon_key))).toMatch(/^vpd_[a-z2-7]{26}$/);
  });

  test("strict base64url", () => {
    const key = Buffer.alloc(32, 1);
    expect(decodeB64Url(key.toString("base64url"), 32)).toEqual(key);
    expect(decodeB64Url(`${key.toString("base64url")}=`, 32)).toBeUndefined();
    expect(decodeB64Url(key.toString("base64"), 32)).toBeUndefined(); // "+" or "/" are not base64url
    expect(decodeB64Url(Buffer.alloc(31).toString("base64url"), 32)).toBeUndefined();
    expect(decodeB64Url(`${"A".repeat(42)}B`, 32)).toBeUndefined(); // non-canonical trailing bits
    expect(decodeB64Url(42, 32)).toBeUndefined();
  });
});
