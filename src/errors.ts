/** Close codes the relay uses (wire 6.4). */
export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  protocolError: 1002,
  unsupportedData: 1003,
  internalError: 1011,
  messageTooLarge: 1009,
  unauthorized: 4001,
  forbidden: 4003,
  hubUnknown: 4004,
  rateLimited: 4008,
  hubReplaced: 4009,
  registerFailed: 4010,
  slowConsumer: 4013,
  channelClosed: 4100,
} as const;

/** The `relay.*` code that travels as the close reason for each relay close code. */
export const CLOSE_REASON: Readonly<Record<number, string>> = {
  [CLOSE.unauthorized]: "relay.unauthorized",
  [CLOSE.forbidden]: "relay.forbidden",
  [CLOSE.hubUnknown]: "relay.hub_unknown",
  [CLOSE.rateLimited]: "relay.rate_limited",
  [CLOSE.hubReplaced]: "relay.hub_replaced",
  [CLOSE.registerFailed]: "relay.register_failed",
  [CLOSE.slowConsumer]: "relay.slow_consumer",
};

export type RelayErrorCode = "relay.invalid_config" | "relay.invalid_request";

/** Thrown when the relay is used wrong (bad config, bad arguments). Wire failures are close codes, not exceptions. */
export class RelayError extends Error {
  readonly code: RelayErrorCode;
  readonly details?: Record<string, unknown>;
  readonly docsUrl: string;

  constructor(
    code: RelayErrorCode,
    message: string,
    options: { cause?: unknown; details?: Record<string, unknown> } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RelayError";
    this.code = code;
    if (options.details) this.details = options.details;
    this.docsUrl = `https://docs.getviewport.com/errors/${code}`;
  }
}
