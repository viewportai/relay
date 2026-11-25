import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { RelayError } from "./errors.js";

/** HKDF salt for the registration key (wire 6.1). Used for nothing else. */
export const REGISTER_SALT = "viewport.relay/v1 register";
export const KEY_BYTES = 32;
export const NONCE_BYTES = 32;
export const HUB_ID = /^vpd_[a-z2-7]{26}$/;

const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/**
 * Validate a configured `public_url` and serialize its origin as the WHATWG URL standard does (wire 6.1):
 * `wss://relay.example`, lowercase, port only when not the default, no trailing dot. Anything that is not a bare
 * ws(s) origin is refused, because the origin is what the daemon's proof is bound to.
 */
export function relayOrigin(publicUrl: string): string {
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch (cause) {
    throw new RelayError("relay.invalid_config", `public_url "${publicUrl}" is not a URL.`, { cause });
  }
  const bad = (why: string) =>
    new RelayError("relay.invalid_config", `public_url "${publicUrl}" ${why}.`, { details: { publicUrl } });
  if (url.protocol !== "wss:" && url.protocol !== "ws:") throw bad("must use ws:// or wss://");
  if (url.username || url.password) throw bad("must not carry credentials");
  if (url.pathname !== "/" || url.search || url.hash || /[?#]/.test(publicUrl)) {
    throw bad("must be an origin only (no path, query or fragment; the relay serves /v1/daemon and /v1/viewer)");
  }
  if (!url.hostname || url.hostname.endsWith(".")) throw bad("must name a host without a trailing dot");
  return `${url.protocol}//${url.host}`;
}

/** Lowercase base32 (RFC 4648 alphabet), no padding. */
export function toBase32(bytes: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(value >> bits) & 31];
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

/** `vpd_` + the first 26 chars of lowercase base32(SHA-256(daemon_key)) (wire 5.1). */
export function hubIdOf(daemonKey: Uint8Array): string {
  if (!isCanonicalX25519(daemonKey)) {
    throw new RelayError("relay.invalid_request", "Daemon key is not a canonical X25519 public key.");
  }
  return `vpd_${toBase32(createHash("sha256").update(daemonKey).digest()).slice(0, 26)}`;
}

/** 32 bytes, little endian, u < 2^255 - 19 (so bit 255 is clear) (wire 5.1). */
export function isCanonicalX25519(key: Uint8Array): boolean {
  if (key.byteLength !== KEY_BYTES) return false;
  if ((key[31]! & 0x80) !== 0) return false;
  // u >= p only when byte 31 is 0x7f, bytes 1..30 are 0xff and byte 0 is >= 0xed.
  if (key[31] !== 0x7f || key[0]! < 0xed) return true;
  for (let i = 1; i < 31; i++) if (key[i] !== 0xff) return true;
  return false;
}

/** Strict base64url (no padding, canonical trailing bits) of exactly `length` bytes. */
export function decodeB64Url(text: unknown, length: number): Buffer | undefined {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64url");
  if (bytes.byteLength !== length || bytes.toString("base64url") !== text) return undefined;
  return bytes;
}

export const x25519PublicKey = (raw: Uint8Array): KeyObject =>
  createPublicKey({ key: { kty: "OKP", crv: "X25519", x: Buffer.from(raw).toString("base64url") }, format: "jwk" });

export const x25519PrivateKey = (raw: Uint8Array): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, raw]), format: "der", type: "pkcs8" });

export const rawPublicKey = (key: KeyObject): Buffer =>
  Buffer.from((key.type === "private" ? createPublicKey(key) : key).export({ format: "jwk" }).x as string, "base64url");

export interface RegisterProofInput {
  nonce: Uint8Array;
  relayKey: Uint8Array;
  daemonKey: Uint8Array;
  origin: string;
}

/**
 * wire 6.1:
 *   key   = HKDF-SHA256(ikm = X25519(daemon_static, relay_ephemeral), salt = REGISTER_SALT, info = relay_origin, L = 32)
 *   proof = HMAC-SHA256(key, nonce || relay_key || daemon_key)
 * X25519 is symmetric, so either side computes it: pass the relay's ephemeral private key and the daemon's public
 * key (relay), or the daemon's private key and the relay's ephemeral public key (daemon).
 * Returns undefined for a non-canonical or low-order peer key.
 */
export function registerProof(
  privateKey: KeyObject,
  peerPublicKey: Uint8Array,
  input: RegisterProofInput,
): Buffer | undefined {
  if (!isCanonicalX25519(peerPublicKey)) return undefined;
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey, publicKey: x25519PublicKey(peerPublicKey) });
  } catch {
    return undefined; // OpenSSL refuses an all-zero result (low-order point)
  }
  if (shared.every((b) => b === 0)) return undefined;
  const key = Buffer.from(hkdfSync("sha256", shared, REGISTER_SALT, input.origin, 32));
  return createHmac("sha256", key).update(input.nonce).update(input.relayKey).update(input.daemonKey).digest();
}

/** One challenge: a fresh X25519 ephemeral key and a 32-byte nonce, used for one registration attempt only. */
export interface Challenge {
  readonly privateKey: KeyObject;
  readonly relayKey: Buffer;
  readonly nonce: Buffer;
  /** The text frame to send. */
  readonly message: string;
}

export function createChallenge(): Challenge {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const relayKey = rawPublicKey(publicKey);
  const nonce = randomBytes(NONCE_BYTES);
  const message = JSON.stringify({
    type: "challenge",
    relay_key_b64: relayKey.toString("base64url"),
    nonce_b64: nonce.toString("base64url"),
  });
  return { privateKey, relayKey, nonce, message };
}

export type RegisterResult =
  | { ok: true; hub: string; daemonKey: Buffer; name?: string }
  | { ok: false; reason: "malformed" | "non_canonical_key" | "bad_proof" };

const MAX_NAME_CHARS = 128;

/** Check a `register` message against the challenge it answers and this relay's origin. Constant-time compare. */
export function verifyRegister(challenge: Challenge, message: unknown, origin: string): RegisterResult {
  if (typeof message !== "object" || message === null || Array.isArray(message))
    return { ok: false, reason: "malformed" };
  const m = message as Record<string, unknown>;
  if (m.type !== "register") return { ok: false, reason: "malformed" };
  const name = m.name;
  if (name !== undefined && (typeof name !== "string" || name.length > MAX_NAME_CHARS)) {
    return { ok: false, reason: "malformed" };
  }
  const daemonKey = decodeB64Url(m.daemon_key_b64, KEY_BYTES);
  const proof = decodeB64Url(m.proof_b64, 32);
  if (!daemonKey || !proof) return { ok: false, reason: "malformed" };
  if (!isCanonicalX25519(daemonKey)) return { ok: false, reason: "non_canonical_key" };
  const expected = registerProof(challenge.privateKey, daemonKey, {
    nonce: challenge.nonce,
    relayKey: challenge.relayKey,
    daemonKey,
    origin,
  });
  // Compare against a dummy on failure so a low-order key costs the same as a wrong proof.
  const ok = timingSafeEqual(expected ?? Buffer.alloc(32), proof) && expected !== undefined;
  if (!ok) return { ok: false, reason: "bad_proof" };
  return { ok: true, hub: hubIdOf(daemonKey), daemonKey, ...(typeof name === "string" ? { name } : {}) };
}
