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

/**
 * The messages a Connect call reads, opened when the iteration starts. Leaving the iteration
 * early cancels the call; an error ends it and is kept as `failure`.
 */
class ReadStream implements GrpcStream {
  failure: GrpcFailure | undefined;
  private readonly _open: (signal: AbortSignal) => Promise<AsyncIterable<Message>>;
  private readonly _signal: AbortSignal | undefined;

  constructor(
    open: (signal: AbortSignal) => Promise<AsyncIterable<Message>>,
    signal: AbortSignal | undefined,
  ) {
    this._open = open;
    this._signal = signal;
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
        request.timeoutMs,
        request.metadata,
        message,
      );
      return { ok: true, message: response.message };
    } catch (e) {
      return { ok: false, failure: failureOf(e) };
    }
  }

  serverStream(method: DescMethod, message: Message, request: GrpcCallRequest): GrpcStream {
    return new ReadStream(
      (signal) => this._stream(method, signal, request, createAsyncIterable([message])),
      request.signal,
    );
  }

  async clientStream(
    method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): Promise<GrpcReply> {
    try {
      let last: Message | undefined;
      for await (const message of await this._stream(method, request.signal, request, messages)) {
        last = message;
      }
      return { ok: true, message: last ?? create(method.output) };
    } catch (e) {
      return { ok: false, failure: failureOf(e) };
    }
  }

  bidiStream(
    method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): GrpcStream {
    return new ReadStream(
      (signal) => this._stream(method, signal, request, messages),
      request.signal,
    );
  }

  close(): void {
    this._sessions.abort();
  }

  /**
   * Opens a streaming call of any kind and gives its answers. A failing source ends the call;
   * `GrpcClient` fails with the source's own error (it keeps it), as on every provider.
   */
  private async _stream(
    method: DescMethod,
    signal: AbortSignal | undefined,
    request: GrpcCallRequest,
    messages: AsyncIterable<Message>,
  ): Promise<AsyncIterable<Message>> {
    const response = await this._transport.stream(
      method as DescMethodStreaming,
      signal,
      request.timeoutMs,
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
