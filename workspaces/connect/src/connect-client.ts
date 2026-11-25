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

/** The failure of whatever a Connect call threw; one that is not a ConnectError is `UNAVAILABLE`. */
function failureOf(thrown: unknown): GrpcFailure {
  const error = ConnectError.from(thrown, Code.Unavailable);
  return {
    code: error.code,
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
      this.failure = failureOf(e);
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

  constructor(target: string, options: ConnectClientOptions, tls?: GrpcTls | true) {
    const baseUrl = `${tls === undefined ? 'http' : 'https'}://${target}`;
    const given = tls === true || tls === undefined ? {} : tls;
    this._sessions = new Http2SessionManager(baseUrl, undefined, {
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
      return { ok: false, failure: failureOf(e) };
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
      return { ok: false, failure: failureOf(e) };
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
  open(target: string, tls?: GrpcTls | true): GrpcChannel {
    return new ConnectChannel(target, this._options, tls);
  }
}
