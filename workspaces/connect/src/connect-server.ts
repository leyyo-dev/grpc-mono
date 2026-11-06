import { createServer, type Http2Server, type ServerHttp2Session } from 'node:http2';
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
  readonly native: Http2Server;
  readonly #routes: ((router: ConnectRouter) => void)[] = [];
  readonly #sessions = new Set<ServerHttp2Session>();
  readonly #options: ConnectServerOptions;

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
    this.#options = given;
    this.native = createServer();
    this.native.on('session', (session) => {
      this.#sessions.add(session);
      session.once('close', () => this.#sessions.delete(session));
    });
  }

  /** Serves the methods of the route. */
  addService(route: GrpcServiceRoute): void {
    const implementation: Record<string, MethodHandler> = {};
    for (const method of route.methods) {
      implementation[method.localName] = this.#handlerOf(route, method);
    }
    this.#routes.push((router) => {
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
        ...this.#options,
        readMaxBytes: this.maxReceiveMessageBytes,
        writeMaxBytes: this.maxSendMessageBytes,
        routes: (router) => {
          for (const route of this.#routes) {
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
        for (const session of this.#sessions) {
          session.destroy();
        }
      }, this.drainTimeoutMs);
      this.native.close(() => {
        clearTimeout(timer);
        resolve();
      });
      for (const session of this.#sessions) {
        session.close();
      }
    });
  }

  /** The Connect handler of a method, by its kind. */
  #handlerOf(route: GrpcServiceRoute, method: DescMethod): MethodHandler {
    const isStreamIn =
      method.methodKind === 'client_streaming' || method.methodKind === 'bidi_streaming';
    const isStreamOut =
      method.methodKind === 'server_streaming' || method.methodKind === 'bidi_streaming';
    const inputOf = (request: Message & AsyncIterable<Message>) =>
      isStreamIn ? { messages: request } : { message: request };
    if (isStreamOut) {
      return (request, context) => this.#write(route, method, inputOf(request), context);
    }
    return (request, context) => this.#answer(route, method, inputOf(request), context);
  }

  /** Runs the call and gives its answer. */
  async #answer(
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
  async *#write(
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
