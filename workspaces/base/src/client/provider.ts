import { DeveloperError, provider, Provider, ProviderSetup } from '@leyyo/core';
import type { DescMethod, Message } from '@bufbuild/protobuf';
import type { GrpcTls } from '../wire/tls-tool.ts';
import type { GrpcFailure } from '../wire/status.ts';
import type { GrpcStream } from '../wire/stream.ts';

/**
 * How long a call may take before it is slow: over `warnMs` it is logged as `warn`, over `errorMs`
 * as `error` (its `durationKind`), as the thresholds of `@leyyo/http`.
 */
export interface DurationThreshold {
  readonly warnMs?: number;
  readonly errorMs?: number;
}

/** Leyyo options of the provider (`.client(...)`): defaults of every `GrpcClient`. */
export interface GrpcClientOptions {
  /** The deadline of a call that gives none and whose client gives none. */
  readonly timeoutMs?: number;
  /** The thresholds of a call that gives none and whose client gives none. */
  readonly durationThreshold?: DurationThreshold;
  /** The `keepAliveMs` of every client that gives none. */
  readonly keepAliveMs?: number;
}

/** How a channel is opened. */
export interface GrpcChannelOptions {
  /**
   * How long the connection may be silent while calls run before it is pinged, in milliseconds; a
   * ping without an answer ends the connection, and the next call opens another. `0` or none sends
   * no pings. The library's own option (`.grpcJs(...)`, `.connect(...)`) wins.
   */
  readonly keepAliveMs?: number;
}

/** Options a provider setup collects, by setup method. */
export interface GrpcClientSetupOptions {
  readonly client?: GrpcClientOptions;
}

/** The setup of a gRPC client provider: `.client(...)`, the library's own method, `.attach()`. */
export class GrpcClientSetup<
  P extends GrpcClientProvider,
  O extends GrpcClientSetupOptions = GrpcClientSetupOptions,
> extends ProviderSetup<P, O> {
  /** The options every gRPC client provider takes. */
  client(options: GrpcClientOptions): this {
    return this.set('client', options);
  }
}

/** A call as `GrpcClient` hands it to the provider: everything is resolved. */
export interface GrpcCallRequest {
  /** Text metadata, keys in lower case. */
  readonly metadata: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /**
   * When the call ends at the latest (epoch milliseconds), fixed when `GrpcClient` prepared it, so
   * a stream opened later (its iteration starts late) keeps it and never outlives the deadline of
   * the call it was made in. Without it the provider counts `timeoutMs` from the moment the
   * channel's method is called.
   */
  readonly deadline?: number;
  readonly signal?: AbortSignal;
}

/** What a call that answers once ended with; network failures, deadlines and cancels are failures too. */
export type GrpcReply =
  | { readonly ok: true; readonly message: Message }
  | { readonly ok: false; readonly failure: GrpcFailure };

/** The connection to one target, opened by the provider for a `GrpcClient`. */
export interface GrpcChannel {
  /** Sends a unary call; never throws. */
  unary(method: DescMethod, message: Message, request: GrpcCallRequest): Promise<GrpcReply>;
  /** Sends a server-streaming call and reads its messages; the deadline covers the whole stream. */
  serverStream(method: DescMethod, message: Message, request: GrpcCallRequest): GrpcStream;
  /**
   * Sends the messages of a client-streaming call as they come, then reads the answer. When
   * `messages` throw, the call is cancelled and rejected with their error, as it is.
   */
  clientStream(
    method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): Promise<GrpcReply>;
  /**
   * Sends and reads the messages of a bidi call at the same time. When `messages` throw, the call
   * is cancelled and its iteration throws their error, as it is.
   */
  bidiStream(
    method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): GrpcStream;
  /** Closes the connection; running calls are cancelled. */
  close(): void;
}

/**
 * Sends the calls of every `GrpcClient` through a gRPC library (grpc-js, Connect). One per
 * process; the clients of target services share it, each with a channel of its own.
 */
export abstract class GrpcClientProvider<N = unknown> extends Provider<N> {
  readonly area = 'grpc-client';
  readonly timeoutMs: number | undefined;
  readonly durationThreshold: DurationThreshold | undefined;
  readonly keepAliveMs: number | undefined;

  /**
   * Takes the library, the name and the options every gRPC client provider shares.
   * @throws {DeveloperError} `leyyo.grpc.client.invalid-options`.
   */
  protected constructor(tech: string, name: string | undefined, options: GrpcClientOptions = {}) {
    super(tech, name);
    checkTimeout(options.timeoutMs);
    checkThreshold(options.durationThreshold);
    checkKeepAlive(options.keepAliveMs);
    this.keepAliveMs = options.keepAliveMs;
    this.timeoutMs = options.timeoutMs;
    this.durationThreshold = options.durationThreshold;
  }

  /**
   * Opens a channel to `target` (`host:port`): plaintext without `tls`, TLS with the system's CAs
   * for `true`, else with the options given (checked by the client already).
   */
  abstract open(target: string, tls?: GrpcTls | true, options?: GrpcChannelOptions): GrpcChannel;
}

/**
 * Checks a timeout given in code: a positive whole number of milliseconds.
 * @throws {DeveloperError} `leyyo.grpc.client.invalid-options`.
 */
export function checkTimeout(timeoutMs: number | undefined): void {
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
    throw new DeveloperError(
      'leyyo.grpc.client.invalid-options',
      'timeoutMs must be a positive whole number of milliseconds',
      {
        option: 'timeoutMs',
        value: timeoutMs,
        hint: 'timeoutMs is the deadline of a call in whole milliseconds above zero; 0, a negative number or a fraction cannot limit a call.',
        fix: "Give a positive integer, e.g. { timeoutMs: 5_000 }, on the call, on .options(...) of the client setup or on the provider's .client(...); leave it out to use the next level's value.",
      },
    );
  }
}

/**
 * Checks a keepalive given in code: a whole number of milliseconds, `0` for none.
 * @throws {DeveloperError} `leyyo.grpc.client.invalid-options`.
 */
export function checkKeepAlive(keepAliveMs: number | undefined): void {
  if (keepAliveMs !== undefined && (!Number.isInteger(keepAliveMs) || keepAliveMs < 0)) {
    throw new DeveloperError(
      'leyyo.grpc.client.invalid-options',
      'keepAliveMs must be a whole number of milliseconds, or 0 for no pings',
      {
        option: 'keepAliveMs',
        value: keepAliveMs,
        hint: 'keepAliveMs is how long a connection with running calls may be silent before it is pinged; a negative number or a fraction is no such time.',
        fix: "Give a whole number, e.g. { keepAliveMs: 30_000 }, on .options(...) of the client setup or on the provider's .client(...); 0 turns the pings off.",
      },
    );
  }
}

/**
 * Checks thresholds given in code: positive whole numbers of milliseconds.
 * @throws {DeveloperError} `leyyo.grpc.client.invalid-options`.
 */
export function checkThreshold(threshold: DurationThreshold | undefined): void {
  for (const [option, value] of Object.entries({
    warnMs: threshold?.warnMs,
    errorMs: threshold?.errorMs,
  })) {
    if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
      throw new DeveloperError(
        'leyyo.grpc.client.invalid-options',
        `${option} must be a positive whole number of milliseconds`,
        {
          option,
          value,
          hint: 'Duration thresholds are whole milliseconds above zero; 0, a negative number or a fraction cannot grade a call.',
          fix: `Give ${option} as a positive integer, e.g. { durationThreshold: { ${option}: 500 } }, on the call, on .options(...) of the client setup or on the provider's .client(...).`,
        },
      );
    }
  }
}

provider.defineArea<GrpcClientProvider>({ area: 'grpc-client', base: GrpcClientProvider });
