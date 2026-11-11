import {
  createSecureServer,
  createServer,
  type Http2SecureServer,
  type Http2Server,
  type ServerHttp2Session,
} from 'node:http2';
import type { AddressInfo } from 'node:net';
import { create, type DescMethod, type Message } from '@bufbuild/protobuf';
import { logger, type ProviderFactory } from '@leyyo/core';
import {
  GrpcServerProvider,
  GrpcServerSetup,
  type GrpcAddress,
  type GrpcFailure,
  type GrpcInbound,
  type GrpcServerSetupOptions,
  type GrpcServiceRoute,
} from '@leyyo/grpc';
import {
  ConnectError,
  Code,
  type ConnectRouter,
  type HandlerContext,
  type ServiceImpl,
} from '@connectrpc/connect';
import { connectNodeAdapter, type ConnectNodeAdapterOptions } from '@connectrpc/connect-node';

/** Options of `.connect(...)`: those of Connect's Node adapter, without the routes. */
export type ConnectServerOptions = Omit<ConnectNodeAdapterOptions, 'routes'>;

/** Options a Connect server setup collects. */
export interface ConnectServerSetupOptions extends GrpcServerSetupOptions {
  readonly connect?: ConnectServerOptions;
}

/** The setup of a Connect server: `.connect(...)`, `.grpc(...)`, `.attach()`. */
export class ConnectServerSetup extends GrpcServerSetup<
  ConnectServerProvider,
  ConnectServerSetupOptions
> {
  /** Connect's own options (`grpcWeb`, `connect`, `interceptors`, ...). */
  connect(options: ConnectServerOptions): this {
    return this.set('connect', options);
  }
}

/** Options of Connect that Leyyo owns; given ones are overridden, with a warning. */
const OWNED = ['readMaxBytes', 'writeMaxBytes'] as const;

/** A Connect handler of one method: a request or the requests in, an answer or the answers out. */
type MethodHandler = (
  request: Message & AsyncIterable<Message>,
  context: HandlerContext,
) => Promise<Message> | AsyncIterable<Message>;

/** The request headers as text metadata, keys in lower case; binary entries are left out. */
function textOf(headers: Headers): Record<string, string> {
  const text: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (!key.endsWith('-bin')) {
      text[key.toLowerCase()] = value;
    }
  });
  return text;
}

/**
 * Serves the controllers of `@leyyo/grpc` with Connect-ES on `node:http2`, on a port of its own:
 * `ConnectServerProvider.create().connect({ grpcWeb: false }).grpc({ port: 50051 }).attach()`. It
 * speaks gRPC, and gRPC-Web and the Connect protocol unless they are turned off. `native` is the
 * HTTP/2 server.
 */
export class ConnectServerProvider extends GrpcServerProvider<Http2Server> {
  readonly native: Http2Server | Http2SecureServer;
  private readonly _routes: ((router: ConnectRouter) => void)[] = [];
  private readonly _sessions = new Set<ServerHttp2Session>();
  private readonly _options: ConnectServerOptions;

  /** The setup of a Connect server: `.connect(...)`, `.grpc(...)`, `.attach()`. */
  static create(name?: string): ConnectServerSetup {
    const factory: ProviderFactory<ConnectServerProvider, ConnectServerSetupOptions> = (o, n) =>
      new ConnectServerProvider(n, o);
    return new ConnectServerSetup(name, factory);
  }

  protected constructor(name: string | undefined, options: Readonly<ConnectServerSetupOptions>) {
    super('connect', name, options.grpc);
    const given = options.connect ?? {};
    const overridden = OWNED.filter((key) => given[key] !== undefined);
    if (overridden.length > 0) {
      logger
        .named('leyyo.grpc.ConnectServerProvider')
        .warn('connect options are overridden by the leyyo grpc options', {
          options: overridden,
        });
    }
    this._options = given;
    const tls = this.tls;
    this.native =
      tls?.cert === undefined || tls.key === undefined
        ? createServer()
        : createSecureServer({
            cert: tls.cert,
            key: tls.key,
            ...(tls.ca === undefined ? {} : { ca: tls.ca }),
            requestCert: tls.isClientCertRequired === true,
            rejectUnauthorized: tls.isClientCertRequired === true,
          });
    this.native.on('session', (session) => {
      this._sessions.add(session);
      session.once('close', () => this._sessions.delete(session));
    });
  }

  /** Serves the methods of the route. */
  addService(route: GrpcServiceRoute): void {
    const implementation: Record<string, MethodHandler> = {};
    for (const method of route.methods) {
      implementation[method.localName] = this._handlerOf(route, method);
    }
    this._routes.push((router) => {
      // The handlers take and give the messages of their method; Connect checks nothing more.
      router.service(
        route.service,
        implementation as unknown as Partial<ServiceImpl<typeof route.service>>,
      );
    });
  }

  /** Mounts the routes and listens, plaintext HTTP/2. */
  listen(): Promise<GrpcAddress> {
    this.native.on(
      'request',
      connectNodeAdapter({
        ...this._options,
        readMaxBytes: this.maxReceiveMessageBytes,
        writeMaxBytes: this.maxSendMessageBytes,
        routes: (router) => {
          for (const route of this._routes) {
            route(router);
          }
        },
      }),
    );
    return new Promise((resolve, reject) => {
      this.native.once('error', reject);
      this.native.listen(this.port, this.host, () => {
        this.native.off('error', reject);
        resolve({ host: this.host, port: (this.native.address() as AddressInfo).port });
      });
    });
  }

  /** Waits for the running calls, at most `drainTimeoutMs`, then cuts the rest. */
  close(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        for (const session of this._sessions) {
          session.destroy();
        }
      }, this.drainTimeoutMs);
      this.native.close(() => {
        clearTimeout(timer);
        resolve();
      });
      for (const session of this._sessions) {
        session.close();
      }
    });
  }

  /** The Connect handler of a method, by its kind. */
  private _handlerOf(route: GrpcServiceRoute, method: DescMethod): MethodHandler {
    const isStreamIn =
      method.methodKind === 'client_streaming' || method.methodKind === 'bidi_streaming';
    const isStreamOut =
      method.methodKind === 'server_streaming' || method.methodKind === 'bidi_streaming';
    const inputOf = (request: Message & AsyncIterable<Message>) =>
      isStreamIn ? { messages: request } : { message: request };
    if (isStreamOut) {
      return (request, context) => this._write(route, method, inputOf(request), context);
    }
    return (request, context) => this._answer(route, method, inputOf(request), context);
  }

  /** Runs the call and gives its answer. */
  private async _answer(
    route: GrpcServiceRoute,
    method: DescMethod,
    input: Pick<GrpcInbound, 'message' | 'messages'>,
    context: HandlerContext,
  ): Promise<Message> {
    const outcome = await route.handle(method, inboundOf(input, context));
    if (!outcome.ok) {
      throw errorOf(outcome.failure);
    }
    if ('message' in outcome) {
      return outcome.message;
    }
    let last: Message | undefined;
    for await (const message of outcome.stream) {
      last = message;
    }
    if (outcome.stream.failure !== undefined) {
      throw errorOf(outcome.stream.failure);
    }
    return last ?? create(method.output);
  }

  /**
   * Runs the call and gives its messages as they come, then the error it ended with.
   * @yields {Message} each answer, as the handler gives it.
   */
  private async *_write(
    route: GrpcServiceRoute,
    method: DescMethod,
    input: Pick<GrpcInbound, 'message' | 'messages'>,
    context: HandlerContext,
  ): AsyncIterable<Message> {
    const outcome = await route.handle(method, inboundOf(input, context));
    if (!outcome.ok) {
      throw errorOf(outcome.failure);
    }
    if ('message' in outcome) {
      yield outcome.message;
      return;
    }
    yield* outcome.stream;
    if (outcome.stream.failure !== undefined) {
      throw errorOf(outcome.stream.failure);
    }
  }
}

/** The call as the server sees it; Connect's signal aborts on cancel and on the deadline. */
function inboundOf(
  input: Pick<GrpcInbound, 'message' | 'messages'>,
  context: HandlerContext,
): GrpcInbound {
  const timeoutMs = context.timeoutMs();
  return {
    ...input,
    metadata: textOf(context.requestHeader),
    signal: context.signal,
    ...(timeoutMs === undefined ? {} : { deadline: new Date(Date.now() + timeoutMs) }),
  };
}

/** The error Connect ends a call with: the status, the message and the details. */
function errorOf(failure: GrpcFailure): ConnectError {
  const name = Code[failure.code] as keyof typeof Code | undefined;
  const error = new ConnectError(failure.message, name === undefined ? Code.Internal : Code[name]);
  error.details = failure.details.map((d) => ({ type: d.type, value: d.value }));
  return error;
}
