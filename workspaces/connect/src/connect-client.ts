import type { ProviderFactory } from '@leyyo/core';
import {
  create,
  type DescMethod,
  type DescMethodStreaming,
  type DescMethodUnary,
  type Message,
} from '@bufbuild/protobuf';
import {
  GrpcClientProvider,
  GrpcClientSetup,
  type GrpcCallRequest,
  type GrpcChannel,
  type GrpcChannelOptions,
  type GrpcClientSetupOptions,
  type GrpcFailure,
  type GrpcReply,
  type GrpcStream,
  type GrpcTls,
} from '@leyyo/grpc';
import { Code, ConnectError, type Transport } from '@connectrpc/connect';
import { createAsyncIterable } from '@connectrpc/connect/protocol';
import {
  createGrpcTransport,
  Http2SessionManager,
  type GrpcTransportOptions,
} from '@connectrpc/connect-node';

/** Options of `.connect(...)`: those of Connect's gRPC transport, without the address. */
export type ConnectClientOptions = Omit<GrpcTransportOptions, 'baseUrl' | 'sessionManager'>;

/** Options a Connect client setup collects. */
export interface ConnectClientSetupOptions extends GrpcClientSetupOptions {
  readonly connect?: ConnectClientOptions;
}

/** The setup of a Connect client provider: `.connect(...)`, `.client(...)`, `.attach()`. */
export class ConnectClientSetup extends GrpcClientSetup<
  ConnectClientProvider,
  ConnectClientSetupOptions
> {
  /** Connect's own transport options (`interceptors`, `pingIntervalMs`, ...). */
  connect(options: ConnectClientOptions): this {
    return this.set('connect', options);
  }
}

/** The codes of Node.js for a connection that was never made. */
const UNCONNECTED: ReadonlySet<unknown> = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/** How Node.js and Connect word a refused stream. */
const REFUSED = /^(Stream closed|http\/2 stream closed) with error code (NGHTTP2_)?REFUSED_STREAM/;

/** The codes of Node.js for a connection, or a stream of it, that ended under the call. */
const LOST: ReadonlySet<unknown> = new Set([
  'ECONNRESET',
  'EPIPE',
  'ERR_HTTP2_GOAWAY_SESSION',
  'ERR_HTTP2_INVALID_STREAM',
  'ERR_HTTP2_SESSION_ERROR',
  'ERR_HTTP2_STREAM_CANCEL',
  'ERR_STREAM_DESTROYED',
]);

/** How Connect words a stream that ended without an answer; Node.js ends a lost one as `CANCEL`. */
const ENDED =
  /^http\/2 stream closed with error code (CANCEL|NO_ERROR \(0x0\) before the response was received)/;

/** Whether the error was made on this side: one the server sent carries its metadata. */
function isLocal(error: ConnectError): boolean {
  return [...error.metadata.keys()].length === 0;
}

/** Whether the server refused the stream: it processed nothing of the call (RFC 9113). */
function isRefused(error: ConnectError): boolean {
  return REFUSED.test(error.rawMessage) && isLocal(error);
}

/** The code of the Node.js error that `error` was made of. */
function causeOf(error: ConnectError): unknown {
  const { cause } = error;
  return typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
}

/** Whether the connection was lost under the call; the server may have done it. */
function isLost(error: ConnectError): boolean {
  return isLocal(error) && (ENDED.test(error.rawMessage) || LOST.has(causeOf(error)));
}

/**
 * Whether no connection was made, so the server never got the call. Connect tells a connect that
 * ran out of time by its text only; a text that changes costs a retry, never a second write.
 */
function isUnconnected(error: ConnectError): boolean {
  const code = causeOf(error);
  return code === undefined
    ? error.rawMessage === 'connection establishment timed out' && isLocal(error)
    : UNCONNECTED.has(code);
}

/**
 * The failure of whatever a Connect call threw; a refused stream, a connection lost while the
 * caller still waited (`signal` did not abort), and what is not a ConnectError, is `UNAVAILABLE`.
 */
function failureOf(thrown: unknown, signal: AbortSignal | undefined): GrpcFailure {
  const error = ConnectError.from(thrown, Code.Unavailable);
  const isStreamRefused = isRefused(error);
  const isUnavailable = isStreamRefused || (signal?.aborted !== true && isLost(error));
  return {
    ...(isStreamRefused || isUnconnected(error) ? { isUnsent: true } : {}),
    code: isUnavailable ? Code.Unavailable : error.code,
    message: error.rawMessage,
    details: error.details.flatMap((d) => ('type' in d ? [{ type: d.type, value: d.value }] : [])),
  };
}

/** What the source of a streaming call threw, kept for its caller. */
interface SourceFailure {
  isFailed: boolean;
  error: unknown;
}

/**
 * The messages of `messages`; what they throw is kept in `source` first, so the caller fails with
 * it as it is, whatever Connect makes of the broken stream. Only the source's own errors count:
 * the error Connect throws in while a request waits (the server failed the call first) ends the
 * source (its `return()`) and goes back to Connect, which fails the call with the server's status.
 * @yields {Message} each request, as it comes.
 */
async function* kept(
  messages: AsyncIterable<Message>,
  source: SourceFailure,
): AsyncIterable<Message> {
  const iterator = messages[Symbol.asyncIterator]();
  let isOpen = true;
  try {
    for (;;) {
      let next: IteratorResult<Message>;
      try {
        next = await iterator.next();
      } catch (e) {
        isOpen = false;
        source.isFailed = true;
        source.error = e;
        throw e;
      }
      if (next.done === true) {
        isOpen = false;
        return;
      }
      yield next.value;
    }
  } finally {
    if (isOpen) {
      // Never awaited and never failing the call: the server's status is what the caller gets.
      void Promise.resolve(iterator.return?.()).catch(() => undefined);
    }
  }
}

/** The milliseconds left until `deadline`, at least 1 (Connect takes a timeout, not a time). */
function timeoutOf(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

/** The deadline of the request: the one `GrpcClient` fixed, else `timeoutMs` from now. */
function deadlineOf(request: GrpcCallRequest): number {
  return request.deadline ?? Date.now() + request.timeoutMs;
}

/**
 * The messages a Connect call reads, opened when the iteration starts. Leaving the iteration
 * early cancels the call; an error ends it and is kept as `failure`.
 */
class ReadStream implements GrpcStream {
  failure: GrpcFailure | undefined;
  private readonly _open: (signal: AbortSignal) => Promise<AsyncIterable<Message>>;
  private readonly _signal: AbortSignal | undefined;
  private readonly _source: SourceFailure | undefined;

  constructor(
    open: (signal: AbortSignal) => Promise<AsyncIterable<Message>>,
    signal: AbortSignal | undefined,
    source?: SourceFailure,
  ) {
    this._open = open;
    this._signal = signal;
    this._source = source;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Message> {
    const own = new AbortController();
    const signal =
      this._signal === undefined ? own.signal : AbortSignal.any([this._signal, own.signal]);
    let isDone = false;
    try {
      yield* await this._open(signal);
      isDone = true;
    } catch (e) {
      isDone = true;
      this.failure = failureOf(e, signal);
    } finally {
      if (!isDone) {
        own.abort();
      }
    }
    if (this._source?.isFailed === true) {
      throw this._source.error;
    }
  }
}

/** A gRPC transport of Connect over one HTTP/2 session per target. */
class ConnectChannel implements GrpcChannel {
  private readonly _sessions: Http2SessionManager;
  private readonly _transport: Transport;

  constructor(
    target: string,
    options: ConnectClientOptions,
    tls?: GrpcTls | true,
    keepAliveMs = 0,
  ) {
    const baseUrl = `${tls === undefined ? 'http' : 'https'}://${target}`;
    const given = tls === true || tls === undefined ? {} : tls;
    // Connect hands its ping, idle and connect options only to a session manager of its own.
    const pings = { ...(keepAliveMs > 0 ? { pingIntervalMs: keepAliveMs } : {}), ...options };
    this._sessions = new Http2SessionManager(baseUrl, pings, {
      ...options.nodeOptions,
      ...(given.ca === undefined ? {} : { ca: given.ca }),
      ...(given.cert === undefined ? {} : { cert: given.cert }),
      ...(given.key === undefined ? {} : { key: given.key }),
      ...(given.serverName === undefined ? {} : { servername: given.serverName }),
    });
    this._transport = createGrpcTransport({
      ...options,
      baseUrl,
      sessionManager: this._sessions,
    });
  }

  async unary(method: DescMethod, message: Message, request: GrpcCallRequest): Promise<GrpcReply> {
    try {
      const response = await this._transport.unary(
        method as DescMethodUnary,
        request.signal,
        timeoutOf(deadlineOf(request)),
        request.metadata,
        message,
      );
      return { ok: true, message: response.message };
    } catch (e) {
      return { ok: false, failure: failureOf(e, request.signal) };
    }
  }

  serverStream(method: DescMethod, message: Message, request: GrpcCallRequest): GrpcStream {
    // Fixed now, not when the iteration opens the call.
    const deadline = deadlineOf(request);
    return new ReadStream(
      (signal) => this._stream(method, signal, request, deadline, createAsyncIterable([message])),
      request.signal,
    );
  }

  async clientStream(
    method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): Promise<GrpcReply> {
    const source: SourceFailure = { isFailed: false, error: undefined };
    try {
      let last: Message | undefined;
      const answers = await this._stream(
        method,
        request.signal,
        request,
        deadlineOf(request),
        kept(messages, source),
      );
      for await (const message of answers) {
        last = message;
      }
      return { ok: true, message: last ?? create(method.output) };
    } catch (e) {
      if (source.isFailed) {
        throw source.error;
      }
      return { ok: false, failure: failureOf(e, request.signal) };
    }
  }

  bidiStream(
    method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): GrpcStream {
    // Fixed now, not when the iteration opens the call.
    const deadline = deadlineOf(request);
    const source: SourceFailure = { isFailed: false, error: undefined };
    return new ReadStream(
      (signal) => this._stream(method, signal, request, deadline, kept(messages, source)),
      request.signal,
      source,
    );
  }

  close(): void {
    this._sessions.abort();
  }

  /**
   * Opens a streaming call of any kind, ending at `deadline`, and gives its answers. A failing
   * source ends the call; the caller fails with the source's own error, as on every provider.
   */
  private async _stream(
    method: DescMethod,
    signal: AbortSignal | undefined,
    request: GrpcCallRequest,
    deadline: number,
    messages: AsyncIterable<Message>,
  ): Promise<AsyncIterable<Message>> {
    const response = await this._transport.stream(
      method as DescMethodStreaming,
      signal,
      timeoutOf(deadline),
      request.metadata,
      messages,
    );
    return response.message;
  }
}

/**
 * Sends the calls of every `GrpcClient` of `@leyyo/grpc` with Connect-ES, over gRPC on
 * `node:http2`: `ConnectClientProvider.create().client({ timeoutMs: 5_000 }).attach()`. `native`
 * is undefined: Connect has a transport per target, which each `GrpcClient` opens.
 */
export class ConnectClientProvider extends GrpcClientProvider<undefined> {
  readonly native = undefined;
  private readonly _options: ConnectClientOptions;

  /** The setup of a Connect client provider: `.connect(...)`, `.client(...)`, `.attach()`. */
  static create(name?: string): ConnectClientSetup {
    const factory: ProviderFactory<ConnectClientProvider, ConnectClientSetupOptions> = (o, n) =>
      new ConnectClientProvider(n, o);
    return new ConnectClientSetup(name, factory);
  }

  protected constructor(name: string | undefined, options: Readonly<ConnectClientSetupOptions>) {
    super('connect', name, options.client);
    this._options = options.connect ?? {};
  }

  /** A gRPC transport of `target`: plaintext HTTP/2 without `tls`, else HTTP/2 over TLS. */
  open(target: string, tls?: GrpcTls | true, options?: GrpcChannelOptions): GrpcChannel {
    return new ConnectChannel(target, this._options, tls, options?.keepAliveMs);
  }
}
