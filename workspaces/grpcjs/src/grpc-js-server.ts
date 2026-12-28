import { logger, type ProviderFactory } from '@leyyo/core';
import type { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { fromBinary, toBinary, type DescMethod, type Message } from '@bufbuild/protobuf';
import {
  GrpcServerProvider,
  GrpcServerSetup,
  grpcStatus,
  type GrpcAddress,
  type GrpcFailure,
  type GrpcInbound,
  type GrpcServerSetupOptions,
  type GrpcServiceRoute,
} from '@leyyo/grpc';
import {
  Metadata,
  Server,
  ServerCredentials,
  type MethodDefinition,
  type ServerDuplexStream,
  type StatusObject,
  type ServerReadableStream,
  type ServerWritableStream,
  type UntypedHandleCall,
  type ServerOptions,
  status,
  type ServerUnaryCall,
  type sendUnaryData,
  type UntypedServiceImplementation,
} from '@grpc/grpc-js';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('GrpcJsServerProvider'));

/** Options of `.grpcJs(...)`: the channel options of the grpc-js server. */
export type GrpcJsServerOptions = Omit<ServerOptions, 'interceptors'>;

/** Options a grpc-js server setup collects. */
export interface GrpcJsServerSetupOptions extends GrpcServerSetupOptions {
  readonly grpcJs?: GrpcJsServerOptions;
}

/** The setup of a grpc-js server: `.grpcJs(...)`, `.grpc(...)`, `.attach()`. */
export class GrpcJsServerSetup extends GrpcServerSetup<
  GrpcJsServerProvider,
  GrpcJsServerSetupOptions
> {
  /** grpc-js's own channel options (`grpc.keepalive_time_ms`, ...). */
  grpcJs(options: GrpcJsServerOptions): this {
    return this.set('grpcJs', options);
  }
}

/** Options of grpc-js that Leyyo owns; given ones are overridden, with a warning. */
const OWNED = ['grpc.max_receive_message_length', 'grpc.max_send_message_length'] as const;

/** The metadata of a call as text, keys in lower case; binary entries are left out. */
function textOf(metadata: Metadata): Record<string, string> {
  const text: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata.getMap())) {
    if (typeof value === 'string') {
      text[key.toLowerCase()] = value;
    }
  }
  return text;
}

/** The failure of an error that escaped the route: `INTERNAL`, nothing of the error shown. */
const INTERNAL: GrpcFailure = { code: 13, message: 'internal error', details: [] };

/** The grpc-js status of a gRPC status code; `INTERNAL` for an unknown one. */
function statusOf(code: number): status {
  const name = status[code] as keyof typeof status | undefined;
  return name === undefined ? status.INTERNAL : status[name];
}

/** The bytes of a Buffer as a plain Uint8Array, so `bytes` fields are never Buffers. */
export function viewOf(bytes: Buffer): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A call of grpc-js, whatever its kind. */
type AnyServerCall =
  | ServerUnaryCall<Message, Message>
  | ServerReadableStream<Message, Message>
  | ServerWritableStream<Message, Message>
  | ServerDuplexStream<Message, Message>;

/** The definition grpc-js serves a method with: its path, its kind and protobuf-es encoding. */
function definitionOf(method: DescMethod): MethodDefinition<Message, Message> {
  return {
    path: `/${method.parent.typeName}/${method.name}`,
    requestStream:
      method.methodKind === 'client_streaming' || method.methodKind === 'bidi_streaming',
    responseStream:
      method.methodKind === 'server_streaming' || method.methodKind === 'bidi_streaming',
    originalName: method.localName,
    requestSerialize: (value) => Buffer.from(toBinary(method.input, value)),
    requestDeserialize: (bytes) => fromBinary(method.input, viewOf(bytes)),
    responseSerialize: (value) => Buffer.from(toBinary(method.output, value)),
    responseDeserialize: (bytes) => fromBinary(method.output, viewOf(bytes)),
  };
}

/**
 * Serves the controllers of `@leyyo/grpc` with grpc-js, on a port of its own:
 * `GrpcJsServerProvider.create().grpcJs({ 'grpc.keepalive_time_ms': 30_000 }).grpc({ port: 50052 }).attach()`.
 * `native` is the grpc-js server.
 */
export class GrpcJsServerProvider extends GrpcServerProvider<Server> {
  readonly native: Server;
  /** The HTTP/2 servers of grpc-js that already have the listener of `_guardErrors`. */
  private readonly _guarded = new WeakSet<EventEmitter>();

  /** The setup of a grpc-js server: `.grpcJs(...)`, `.grpc(...)`, `.attach()`. */
  static create(name?: string): GrpcJsServerSetup {
    const factory: ProviderFactory<GrpcJsServerProvider, GrpcJsServerSetupOptions> = (o, n) =>
      new GrpcJsServerProvider(n, o);
    return new GrpcJsServerSetup(name, factory);
  }

  protected constructor(name: string | undefined, options: Readonly<GrpcJsServerSetupOptions>) {
    super('grpc-js', name, options.grpc);
    const given = options.grpcJs ?? {};
    const overridden = OWNED.filter((key) => given[key] !== undefined);
    if (overridden.length > 0) {
      log.warn('grpc-js options are overridden by the leyyo grpc options', {
        options: overridden,
      });
    }
    this.native = new Server({
      ...given,
      'grpc.max_receive_message_length': this.maxReceiveMessageBytes,
      'grpc.max_send_message_length': this.maxSendMessageBytes,
    });
  }

  /** Whether a stop past its drain time cut the running calls. */
  private _isForced = false;
  private readonly _isServerCut = (): boolean => this._isForced;

  /** Serves the methods of the route. */
  addService(route: GrpcServiceRoute): void {
    const definition: Record<string, MethodDefinition<Message, Message>> = {};
    const implementation: UntypedServiceImplementation = {};
    for (const method of route.methods) {
      definition[method.localName] = definitionOf(method);
      implementation[method.localName] = this._handlerOf(route, method);
    }
    this.native.addService(definition, implementation);
  }

  /** Binds the port: plaintext, or TLS when the server has `tls`. */
  listen(): Promise<GrpcAddress> {
    const tls = this.tls;
    const credentials =
      tls?.cert === undefined || tls.key === undefined
        ? ServerCredentials.createInsecure()
        : ServerCredentials.createSsl(
            tls.ca === undefined ? null : Buffer.from(tls.ca),
            [{ private_key: Buffer.from(tls.key), cert_chain: Buffer.from(tls.cert) }],
            tls.isClientCertRequired === true,
          );
    return new Promise((resolve, reject) => {
      this.native.bindAsync(`${this.host}:${String(this.port)}`, credentials, (error, port) => {
        if (error === null) {
          this._guardErrors();
          resolve({ host: this.host, port });
        } else {
          reject(error);
        }
      });
    });
  }

  /** Waits for the running calls, at most `drainTimeoutMs`, then cuts the rest. */
  close(timeoutMs = this.drainTimeoutMs): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          this._isForced = true;
          this.native.forceShutdown();
          resolve();
        },
        Math.min(this.drainTimeoutMs, timeoutMs),
      );
      this.native.tryShutdown(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /**
   * grpc-js removes its own `'error'` listener of each HTTP/2 server once it listens, so a later
   * error of the listening server (EMFILE on accept) would have no listener: Node throws it as an
   * uncaught exception, which ends the process. A listener of our own logs it instead. grpc-js
   * has no public access to its servers, so they are read from its `http2Servers` map.
   */
  private _guardErrors(): void {
    const servers = (this.native as unknown as { http2Servers?: Map<EventEmitter, unknown> })
      .http2Servers;
    if (servers === undefined) {
      return;
    }
    for (const server of servers.keys()) {
      if (this._guarded.has(server)) {
        continue;
      }
      this._guarded.add(server);
      server.on('error', (e: unknown) => {
        log.error('grpc server error', e, {
          host: this.host,
          port: this.port,
        });
      });
    }
  }

  /** The grpc-js handler of a method, by its kind. */
  private _handlerOf(route: GrpcServiceRoute, method: DescMethod): UntypedHandleCall {
    switch (method.methodKind) {
      case 'unary':
        return (call: ServerUnaryCall<Message, Message>, callback: sendUnaryData<Message>) => {
          this._answer(route, method, call, { message: call.request }, callback);
        };
      case 'client_streaming':
        return (call: ServerReadableStream<Message, Message>, callback: sendUnaryData<Message>) => {
          this._answer(route, method, call, { messages: requestsOf(call) }, callback);
        };
      case 'server_streaming':
        return (call: ServerWritableStream<Message, Message>) => {
          this._write(route, method, call, { message: call.request });
        };
      case 'bidi_streaming':
        return (call: ServerDuplexStream<Message, Message>) => {
          this._write(route, method, call, { messages: requestsOf(call) });
        };
    }
  }

  /**
   * Runs the call and answers it exactly once: an error nobody expected (the route, the stream
   * of the answer) is logged and answered `INTERNAL`, so the client never waits for its deadline
   * and the error never escapes as an unhandled rejection.
   */
  private _answer(
    route: GrpcServiceRoute,
    method: DescMethod,
    call: AnyServerCall,
    input: Pick<GrpcInbound, 'message' | 'messages'>,
    callback: sendUnaryData<Message>,
  ): void {
    let isAnswered = false;
    const answer: sendUnaryData<Message> = (error, value) => {
      if (!isAnswered) {
        isAnswered = true;
        callback(error, value);
      }
    };
    this._run(route, method, call, input, answer).catch((e: unknown) => {
      this._logFailed(method, e);
      answer(endStatusOf(INTERNAL));
    });
  }

  /** Runs the call and hands its answer to `callback`. */
  private async _run(
    route: GrpcServiceRoute,
    method: DescMethod,
    call: AnyServerCall,
    input: Pick<GrpcInbound, 'message' | 'messages'>,
    callback: sendUnaryData<Message>,
  ): Promise<void> {
    const outcome = await route.handle(method, inboundOf(call, input, this._isServerCut));
    if (!outcome.ok) {
      callback(endStatusOf(outcome.failure));
      return;
    }
    sendMetadata(call, outcome.metadata);
    if ('message' in outcome) {
      callback(null, outcome.message);
    } else {
      callback(null, await lastOf(outcome.stream));
    }
  }

  /**
   * Writes the messages of a streaming call; an error nobody expected (the route, the stream of
   * the answer, a call reset while waiting for `drain`) is logged and ends the call `INTERNAL`,
   * unless the client already left. It never escapes as an unhandled rejection.
   */
  private _write(
    route: GrpcServiceRoute,
    method: DescMethod,
    call: ServerWritableStream<Message, Message> | ServerDuplexStream<Message, Message>,
    input: Pick<GrpcInbound, 'message' | 'messages'>,
  ): void {
    this._stream(route, method, call, input).catch((e: unknown) => {
      this._logFailed(method, e);
      if (!call.cancelled && !call.writableEnded) {
        call.emit('error', endStatusOf(INTERNAL));
      }
    });
  }

  /** Logs an error that escaped the route of a call. */
  private _logFailed(method: DescMethod, e: unknown): void {
    log.error('grpc call failed', e, {
      service: method.parent.typeName,
      method: method.name,
    });
  }

  /** Runs the call and writes its messages as they come, waiting when the client is slow. */
  private async _stream(
    route: GrpcServiceRoute,
    method: DescMethod,
    call: ServerWritableStream<Message, Message> | ServerDuplexStream<Message, Message>,
    input: Pick<GrpcInbound, 'message' | 'messages'>,
  ): Promise<void> {
    const inbound = inboundOf(call, input, this._isServerCut);
    const outcome = await route.handle(method, inbound);
    if (!outcome.ok) {
      call.emit('error', endStatusOf(outcome.failure));
      return;
    }
    sendMetadata(call, outcome.metadata);
    if ('message' in outcome) {
      call.write(outcome.message);
      call.end();
      return;
    }
    // A cancelled call never drains: stop writing, which stops the handler too.
    const aborted = once(inbound.signal, 'abort');
    for await (const message of outcome.stream) {
      if (inbound.signal.aborted) {
        break;
      }
      if (!call.write(message)) {
        await Promise.race([once(call, 'drain'), aborted]);
      }
    }
    if (inbound.signal.aborted) {
      return;
    }
    if (outcome.stream.failure === undefined) {
      call.end();
    } else {
      call.emit('error', endStatusOf(outcome.stream.failure));
    }
  }
}

/** Sends the response headers of a call before its first message, when it has some. */
function sendMetadata(
  call: AnyServerCall,
  metadata: Readonly<Record<string, string>> | undefined,
): void {
  if (metadata === undefined) {
    return;
  }
  const headers = new Metadata();
  for (const [key, value] of Object.entries(metadata)) {
    headers.set(key, value);
  }
  call.sendMetadata(headers);
}

/**
 * The requests of a client-streaming or bidi call. The stream's own iterator destroys the call
 * when the requests end (`destroyOnReturn`), which on a bidi call also kills the side the answers
 * are written to; this one leaves the call to grpc-js.
 */
function requestsOf(
  call: ServerReadableStream<Message, Message> | ServerDuplexStream<Message, Message>,
): AsyncIterable<Message> {
  return call.iterator({ destroyOnReturn: false }) as AsyncIterable<Message>;
}

/** The call as the server sees it; the signal aborts when the client cancels or the deadline passes. */
function inboundOf(
  call: AnyServerCall,
  input: Pick<GrpcInbound, 'message' | 'messages'>,
  isServerCut: () => boolean,
): GrpcInbound {
  const aborted = new AbortController();
  (call as unknown as EventEmitter).once('cancelled', () => {
    aborted.abort();
  });
  const deadline = call.getDeadline();
  const at = deadline instanceof Date ? deadline.getTime() : deadline;
  return {
    ...input,
    metadata: textOf(call.metadata),
    peer: call.getPeer(),
    signal: aborted.signal,
    isServerCut,
    ...(Number.isFinite(at) ? { deadline: new Date(at) } : {}),
  };
}

/**
 * The status grpc-js ends a failed call with: the code, the message and the details in the
 * trailer. grpc-js takes a plain status object for both the callback and a stream's `error`.
 */
function endStatusOf(failure: GrpcFailure): Partial<StatusObject> {
  const trailer = new Metadata();
  trailer.set('grpc-status-details-bin', Buffer.from(grpcStatus.toStatusBin(failure)));
  return { code: statusOf(failure.code), details: failure.message, metadata: trailer };
}

/** The last message of a stream; the server never gives a stream for a single answer. */
async function lastOf(stream: AsyncIterable<Message>): Promise<Message | null> {
  let last: Message | null = null;
  for await (const message of stream) {
    last = message;
  }
  return last;
}
