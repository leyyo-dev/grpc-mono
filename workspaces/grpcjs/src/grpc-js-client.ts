import type { ProviderFactory } from '@leyyo/core';
import { once } from 'node:events';
import { fromBinary, toBinary, type DescMethod, type Message } from '@bufbuild/protobuf';
import {
  GrpcClientProvider,
  GrpcClientSetup,
  grpcStatus,
  type GrpcCallRequest,
  type GrpcChannel,
  type GrpcClientSetupOptions,
  type GrpcFailure,
  type GrpcReply,
  type GrpcStream,
  type GrpcTls,
} from '@leyyo/grpc';
import {
  Client,
  credentials,
  Metadata,
  type CallOptions,
  type ChannelOptions,
  type ClientDuplexStream,
  type ClientReadableStream,
  type ClientWritableStream,
  type ServiceError,
} from '@grpc/grpc-js';
import { viewOf } from './grpc-js-server.ts';

/** Options of `.grpcJs(...)`: the channel options of every grpc-js client. */
export type GrpcJsClientOptions = ChannelOptions;

/** Options a grpc-js client setup collects. */
export interface GrpcJsClientSetupOptions extends GrpcClientSetupOptions {
  readonly grpcJs?: GrpcJsClientOptions;
}

/** The setup of a grpc-js client provider: `.grpcJs(...)`, `.client(...)`, `.attach()`. */
export class GrpcJsClientSetup extends GrpcClientSetup<
  GrpcJsClientProvider,
  GrpcJsClientSetupOptions
> {
  /** grpc-js's own channel options (`grpc.keepalive_time_ms`, ...). */
  grpcJs(options: GrpcJsClientOptions): this {
    return this.set('grpcJs', options);
  }
}

/** A writable side of a grpc-js call: client-streaming or bidi. */
type Outgoing = ClientWritableStream<Message> | ClientDuplexStream<Message, Message>;

/** The failure of a grpc-js error: its status, its message and the details of its trailer. */
function failureOf(error: Partial<ServiceError> | null | undefined): GrpcFailure {
  const [bin] = error?.metadata?.get('grpc-status-details-bin') ?? [];
  return grpcStatus.fromStatusBin(
    error?.code ?? 13,
    error?.details ?? 'no answer',
    bin instanceof Buffer ? viewOf(bin) : undefined,
  );
}

/**
 * Sends the messages as they come, waiting when the server is slow; a failing source cancels the
 * call, and `GrpcClient` fails with the source's own error (it keeps it), as on every provider.
 */
async function pump(call: Outgoing, messages: AsyncIterable<Message>): Promise<void> {
  try {
    for await (const message of messages) {
      if (!call.write(message)) {
        await once(call, 'drain');
      }
    }
    call.end();
  } catch {
    call.cancel();
  }
}

/**
 * The messages a grpc-js call reads, opened when the iteration starts. Leaving the iteration
 * early cancels the call; an error ends it and is kept as `failure`.
 */
class ReadStream implements GrpcStream {
  failure: GrpcFailure | undefined;
  private readonly _open: () =>
    ClientReadableStream<Message> | ClientDuplexStream<Message, Message>;

  constructor(open: () => ClientReadableStream<Message> | ClientDuplexStream<Message, Message>) {
    this._open = open;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Message> {
    const call = this._open();
    let isDone = false;
    try {
      for await (const message of call as AsyncIterable<Message>) {
        yield message;
      }
      isDone = true;
    } catch (e) {
      isDone = true;
      this.failure = failureOf(e as Partial<ServiceError>);
    } finally {
      if (!isDone) {
        // The cancel ends the call with an error nobody reads any more.
        call.on('error', () => undefined);
        call.cancel();
      }
    }
  }
}

/** One grpc-js client per target. */
class GrpcJsChannel implements GrpcChannel {
  private readonly _client: Client;

  constructor(target: string, options: ChannelOptions, tls?: GrpcTls | true) {
    if (tls === undefined) {
      this._client = new Client(target, credentials.createInsecure(), options);
      return;
    }
    const given = tls === true ? {} : tls;
    const pem = (text: string | undefined): Buffer | null =>
      text === undefined ? null : Buffer.from(text);
    this._client = new Client(
      target,
      credentials.createSsl(pem(given.ca), pem(given.key), pem(given.cert)),
      given.serverName === undefined
        ? options
        : {
            ...options,
            // The name the server certificate is checked against, and the authority sent.
            'grpc.ssl_target_name_override': given.serverName,
            'grpc.default_authority': given.serverName,
          },
    );
  }

  unary(method: DescMethod, message: Message, request: GrpcCallRequest): Promise<GrpcReply> {
    return new Promise((resolve) => {
      const call = this._client.makeUnaryRequest<Message, Message>(
        pathOf(method),
        serializerOf(method),
        deserializerOf(method),
        message,
        metadataOf(request),
        optionsOf(request),
        replyTo(resolve),
      );
      cancelOn(request, call);
    });
  }

  serverStream(method: DescMethod, message: Message, request: GrpcCallRequest): GrpcStream {
    return new ReadStream(() => {
      const call = this._client.makeServerStreamRequest<Message, Message>(
        pathOf(method),
        serializerOf(method),
        deserializerOf(method),
        message,
        metadataOf(request),
        optionsOf(request),
      );
      cancelOn(request, call);
      return call;
    });
  }

  clientStream(
    method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): Promise<GrpcReply> {
    return new Promise((resolve) => {
      const call = this._client.makeClientStreamRequest<Message, Message>(
        pathOf(method),
        serializerOf(method),
        deserializerOf(method),
        metadataOf(request),
        optionsOf(request),
        replyTo(resolve),
      );
      cancelOn(request, call);
      void pump(call, messages);
    });
  }

  bidiStream(
    method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): GrpcStream {
    return new ReadStream(() => {
      const call = this._client.makeBidiStreamRequest<Message, Message>(
        pathOf(method),
        serializerOf(method),
        deserializerOf(method),
        metadataOf(request),
        optionsOf(request),
      );
      cancelOn(request, call);
      void pump(call, messages);
      return call;
    });
  }

  close(): void {
    this._client.close();
  }
}

/** `/package.Service/Method`. */
function pathOf(method: DescMethod): string {
  return `/${method.parent.typeName}/${method.name}`;
}

/** Encodes the requests of the method. */
function serializerOf(method: DescMethod): (value: Message) => Buffer {
  return (value) => Buffer.from(toBinary(method.input, value));
}

/** Decodes the answers of the method. */
function deserializerOf(method: DescMethod): (bytes: Buffer) => Message {
  return (bytes) => fromBinary(method.output, viewOf(bytes));
}

/** The metadata of the request. */
function metadataOf(request: GrpcCallRequest): Metadata {
  const metadata = new Metadata();
  for (const [key, value] of Object.entries(request.metadata)) {
    metadata.set(key, value);
  }
  return metadata;
}

/** The deadline of the request. */
function optionsOf(request: GrpcCallRequest): CallOptions {
  return { deadline: Date.now() + request.timeoutMs };
}

/** Resolves a call that answers once with its answer or its failure. */
function replyTo(
  resolve: (reply: GrpcReply) => void,
): (error: ServiceError | null, value?: Message) => void {
  return (error, value) => {
    resolve(
      error === null && value !== undefined
        ? { ok: true, message: value }
        : { ok: false, failure: failureOf(error) },
    );
  };
}

/**
 * Cancels the call when the caller's signal aborts, at once when it already has; the listener is
 * removed when the call ends (its `status`), so a long-lived signal keeps no ended call.
 */
function cancelOn(
  request: GrpcCallRequest,
  call: { cancel(): void; once(event: 'status', listener: () => void): unknown },
): void {
  const { signal } = request;
  if (signal === undefined) {
    return;
  }
  if (signal.aborted) {
    call.cancel();
    return;
  }
  const onAbort = (): void => {
    call.cancel();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  call.once('status', () => {
    signal.removeEventListener('abort', onAbort);
  });
}

/**
 * Sends the calls of every `GrpcClient` of `@leyyo/grpc` with grpc-js:
 * `GrpcJsClientProvider.create().client({ timeoutMs: 5_000 }).attach()`. `native` is undefined:
 * grpc-js has a client per target, which each `GrpcClient` opens.
 */
export class GrpcJsClientProvider extends GrpcClientProvider<undefined> {
  readonly native = undefined;
  private readonly _options: ChannelOptions;

  /** The setup of a grpc-js client provider: `.grpcJs(...)`, `.client(...)`, `.attach()`. */
  static create(name?: string): GrpcJsClientSetup {
    const factory: ProviderFactory<GrpcJsClientProvider, GrpcJsClientSetupOptions> = (o, n) =>
      new GrpcJsClientProvider(n, o);
    return new GrpcJsClientSetup(name, factory);
  }

  protected constructor(name: string | undefined, options: Readonly<GrpcJsClientSetupOptions>) {
    super('grpc-js', name, options.client);
    this._options = options.grpcJs ?? {};
  }

  /** A grpc-js client of `target`: plaintext without `tls`, else TLS. */
  open(target: string, tls?: GrpcTls | true): GrpcChannel {
    return new GrpcJsChannel(target, this._options, tls);
  }
}
