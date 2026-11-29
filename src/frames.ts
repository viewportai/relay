/**
 * Daemon socket binary framing (wire 6.1): `op (1 byte) || conn (4 bytes, big endian) || body`.
 * The relay reads `op` and `conn` and treats `body` as opaque bytes (wire 4.1, 6.3).
 */
export const OP = { open: 0x10, data: 0x11, close: 0x12 } as const;
type Op = (typeof OP)[keyof typeof OP];

export const FRAME_HEADER_BYTES = 5;
export const MAX_CONN = 0xffff_ffff;

interface Frame {
  op: number;
  conn: number;
  body: Buffer;
}

/**
 * The frame gets its own memory (never Node's shared 8 KiB pool): a frame can sit in a daemon's queue for long, and
 * a small pooled frame would keep the whole pool slab alive however little of it the frame uses.
 */
export function encodeFrame(op: Op, conn: number, body: Uint8Array): Buffer {
  const out = Buffer.allocUnsafeSlow(FRAME_HEADER_BYTES + body.byteLength);
  out[0] = op;
  out.writeUInt32BE(conn, 1);
  out.set(body, FRAME_HEADER_BYTES);
  return out;
}

export function decodeFrame(bytes: Buffer): Frame | undefined {
  if (bytes.byteLength < FRAME_HEADER_BYTES) return undefined;
  return { op: bytes[0]!, conn: bytes.readUInt32BE(1), body: bytes.subarray(FRAME_HEADER_BYTES) };
}

/** `close` body: 2-byte close code, then optional UTF-8 reason. */
export function encodeCloseBody(code: number, reason = ""): Buffer {
  const text = Buffer.from(reason, "utf8");
  const out = Buffer.allocUnsafe(2 + text.byteLength);
  out.writeUInt16BE(code, 0);
  out.set(text, 2);
  return out;
}

export function decodeCloseBody(body: Buffer): { code: number; reason: string } | undefined {
  if (body.byteLength < 2) return undefined;
  let reason = "";
  try {
    reason = new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(2));
  } catch {
    reason = "";
  }
  return { code: body.readUInt16BE(0), reason };
}

/** WebSocket close reasons are at most 123 bytes. Cut on a code point boundary. */
export function clipReason(reason: string, maxBytes = 123): string {
  if (Buffer.byteLength(reason, "utf8") <= maxBytes) return reason;
  let out = "";
  for (const ch of reason) {
    if (Buffer.byteLength(out + ch, "utf8") > maxBytes) break;
    out += ch;
  }
  return out;
}
