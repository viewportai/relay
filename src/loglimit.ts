/** Default window for rate-limited log lines. */
export const LOG_WINDOW_MS = 60_000;
/** Keys tracked per window across all events; past it new keys share one overflow key per event. */
const DEFAULT_MAX_KEYS = 256;
const OVERFLOW = "*";

export type LimitedLevel = "info" | "warn" | "error";

interface Entry {
  level: LimitedLevel;
  event: string;
  windowStart: number;
  suppressed: number;
  /** Fields of the last suppressed line, reported with the count when the window closes. */
  fields: Record<string, unknown> | undefined;
}

export interface Suppressed {
  level: LimitedLevel;
  event: string;
  fields: Record<string, unknown>;
}

/**
 * Bounds log lines a peer can trigger at will (refused sockets, failed admissions): at most one line per (event, key)
 * per window. The first line of a window is written at once; later ones are counted, and the count rides on the next
 * line for that key (`suppressed`) or is flushed by `sweep` once the window closes, so totals stay recoverable from
 * the log. Metrics are counted elsewhere and stay exact.
 *
 * Bounded: past `maxKeys` live keys, new keys share one overflow key per event, so a flood from many IPs still writes
 * at most `maxKeys + events` lines per window, plus as many summaries.
 */
export class LogLimiter {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly windowMs = LOG_WINDOW_MS,
    private readonly maxKeys = DEFAULT_MAX_KEYS,
  ) {}

  /** Undefined: suppress this line. Otherwise write it, adding `suppressed` when it is above 0. */
  take(
    level: LimitedLevel,
    event: string,
    key: string,
    now: number,
    fields?: Record<string, unknown>,
  ): { suppressed: number } | undefined {
    let id = `${event}|${key}`;
    let entry = this.entries.get(id);
    if (!entry && this.entries.size >= this.maxKeys) {
      id = `${event}|${OVERFLOW}`;
      entry = this.entries.get(id);
    }
    if (entry && now - entry.windowStart < this.windowMs) {
      entry.suppressed += 1;
      entry.fields = fields;
      return undefined;
    }
    const suppressed = entry?.suppressed ?? 0;
    this.entries.set(id, { level, event, windowStart: now, suppressed: 0, fields: undefined });
    return { suppressed };
  }

  /** Forget closed windows; returns one summary per closed window that suppressed lines, for the caller to write. */
  sweep(now: number): Suppressed[] {
    const out: Suppressed[] = [];
    for (const [id, entry] of this.entries) {
      if (now - entry.windowStart < this.windowMs) continue;
      this.entries.delete(id);
      if (entry.suppressed > 0)
        out.push({ level: entry.level, event: entry.event, fields: { ...entry.fields, suppressed: entry.suppressed } });
    }
    return out;
  }

  get size(): number {
    return this.entries.size;
  }
}
