import { create, type DescMethod, type DescService, type Message } from '@bufbuild/protobuf';
import {
  asl,
  builtin,
  compileHandler,
  correlation,
  defineEndpoint,
  defineHost,
  defineInterceptor,
  Injectable,
  logger,
  OnDrain,
  OnReady,
  provider,
  registry,
  setupError,
  stereotypes,
  toErrorResult,
  token,
  type AnyClass,
  type CompileOptions,
  type HandlerContext,
  type HandlerPlan,
  type UniversalDecorator,
} from '@leyyo/core';
import { messageTool } from '../wire/message.ts';
import { grpcStatus, type GrpcFailure } from '../wire/status.ts';
import type { GrpcStream } from '../wire/stream.ts';
import { grpcCall } from './grpc-call.ctx.ts';
import {
  GrpcServerProvider,
  type GrpcAddress,
  type GrpcInbound,
  type GrpcOutcome,
} from './provider.ts';

/** The running call, for handlers and middleware: `ctx.get(GRPC_CALL)`. */
export interface GrpcCall {
  /** The full name of the service, e.g. `orders.v1.OrderService`. */
  readonly service: string;
  /** The method as the `.proto` names it, e.g. `GetOrder`. */
  readonly method: string;
  /** `/orders.v1.OrderService/GetOrder`. */
  readonly path: string;
  /** Text metadata, keys in lower case. */
  readonly metadata: Readonly<Record<string, string>>;
  readonly peer?: string;
  readonly deadline?: Date;
  /** Aborted when the client cancels or the deadline passes. */
  readonly signal: AbortSignal;
}

/**
 * The call of the running handler, kept in its handler context (`ctx.setLocal`), never in the
 * async local storage, which holds only the call fields (`grpcCall`).
 */
export const GRPC_CALL = token<GrpcCall>('leyyo.grpc.Call');

/** The messages a streaming handler returned, taken before the answer is serialized. */
const STREAM_OUTPUT = token<AsyncIterable<unknown>>('leyyo.grpc.StreamOutput');

declare module '@leyyo/core' {
  interface StereotypeMap {
    'grpc-controller': true;
  }
}

// The registry is global and tests load this module again; the kinds are defined once.
registry.defineContext('grpc');
if (!stereotypes.has('grpc-controller')) {
  stereotypes.define('grpc-controller', {
    description: 'A class that serves the methods of a gRPC service',
    suffix: 'grpc',
    overrides: ['service', 'host'],
  });
}

/** `methodKind` of protobuf-es as the `type` call field. */
const TYPES: Readonly<Record<DescMethod['methodKind'], string>> = {
  unary: 'unary',
  server_streaming: 'server-stream',
  client_streaming: 'client-stream',
  bidi_streaming: 'bidi',
};

/** Whether a value can be iterated asynchronously: what a streaming handler returns. */
function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Partial<AsyncIterable<unknown>>)[Symbol.asyncIterator] === 'function'
  );
}

const controllerDef = builtin('leyyo.grpc.GrpcController', () =>
  defineHost<DescService>({
    fqn: 'leyyo.grpc.GrpcController',
    context: 'grpc',
    stereotype: 'grpc-controller',
    validate: (service) => {
      if ((service as Partial<DescService> | undefined)?.kind !== 'service') {
        throw setupError(
          'leyyo.grpc.invalid-service',
          '@GrpcController takes the generated service, e.g. @GrpcController(OrderService)',
          {},
        );
      }
    },
  }),
);

const methodDef = builtin('leyyo.grpc.GrpcMethod', () =>
  defineEndpoint<string>({
    fqn: 'leyyo.grpc.GrpcMethod',
    context: 'grpc',
    validate: (name) => {
      if (!/^[a-z][A-Za-z0-9]*$/.test(name)) {
        throw setupError(
          'leyyo.grpc.invalid-method',
          `@GrpcMethod takes the method's name in the generated service, e.g. 'getOrder': '${name}'`,
          { method: name },
        );
      }
    },
  }),
);

/**
 * Keeps the messages a streaming handler returns out of the answer's serialization: they go to
 * the handler context, the answer is empty. Every `@GrpcMethod` carries it, innermost.
 */
const streamDef = builtin('leyyo.grpc.StreamOutput', () =>
  defineInterceptor({
    fqn: 'leyyo.grpc.StreamOutput',
    contexts: ['grpc'],
    targets: ['method'],
    callback: async (ctx: HandlerContext, _options: undefined, call: () => Promise<unknown>) => {
      const result = await call();
      if (isAsyncIterable(result)) {
        ctx.setLocal(STREAM_OUTPUT, result);
        return undefined;
      }
      return result;
    },
  }),
);

/**
 * A class whose methods serve the methods of a gRPC service: `@GrpcController(OrderService)`,
 * with the service generated from the `.proto` (protobuf-es). Controllers are injectable.
 */
export const GrpcController = controllerDef.factory((service: DescService) =>
  controllerDef.decorate(service),
);

/**
 * Serves a method of the controller's service, by its name in the generated service
 * (`@GrpcMethod('getOrder')` for `rpc GetOrder`). A unary or client-streaming handler returns the
 * answer (a message or its init shape); a server-streaming or bidi one returns the messages as
 * an `AsyncIterable` (an `async function*`). A client-streaming or bidi handler takes the
 * requests as an `AsyncIterable`, the others the request.
 */
export const GrpcMethod = methodDef.factory((name: string): UniversalDecorator => {
  const endpoint = methodDef.decorate(name);
  const stream = streamDef.decorate();
  return (value, context) => {
    stream(value, context);
    endpoint(value, context);
  };
});

/** A served method and its compiled handler. */
interface Served {
  readonly method: DescMethod;
  readonly plan: HandlerPlan;
  readonly target: string;
}

/** Runs `fn` in the context of the call. */
type Within = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * The messages of a streaming handler as the provider writes them: each one made a message of
 * the method's output, pulled in the call's context; an error of the handler ends the stream
 * with its failure. The client's cancel or a passed deadline stops the handler (`return`).
 */
class OutputStream implements GrpcStream {
  failure: GrpcFailure | undefined;
  readonly #source: AsyncIterable<unknown>;
  readonly #method: DescMethod;
  readonly #signal: AbortSignal;
  readonly #within: Within;

  constructor(
    source: AsyncIterable<unknown>,
    method: DescMethod,
    signal: AbortSignal,
    within: Within,
  ) {
    this.#source = source;
    this.#method = method;
    this.#signal = signal;
    this.#within = within;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Message> {
    const iterator = this.#source[Symbol.asyncIterator]();
    let isDone = false;
    try {
      while (!this.#signal.aborted) {
        let next: IteratorResult<unknown>;
        // Only the handler's errors end the stream with a failure; an error the provider throws
        // in (a destroyed stream) stops the handler below.
        try {
          next = await this.#within(() => iterator.next());
        } catch (e) {
          isDone = true;
          this.failure = await this.#within(() => Promise.resolve(failureOf(e)));
          return;
        }
        if (next.done === true) {
          isDone = true;
          return;
        }
        yield create(this.#method.output, next.value as Message);
      }
    } finally {
      if (!isDone) {
        await this.#within(async () => {
          await iterator.return?.();
        });
      }
      await this.#within(() => {
        grpcCall.set('status', this.failure?.code ?? (isDone ? 0 : 1));
        return Promise.resolve();
      });
    }
  }
}

/** The failure of an error thrown in the call's context; logged when it is the server's (5xx). */
function failureOf(thrown: unknown): GrpcFailure {
  const result = toErrorResult(thrown, asl.correlationId);
  if (result.ok) {
    return { code: 13, message: 'internal error', details: [] };
  }
  if (result.status >= 500) {
    logger.named('leyyo.grpc.GrpcServer').error('grpc call failed', result.error, {
      service: grpcCall.service,
      method: grpcCall.method,
    });
  }
  return grpcStatus.failureOf(result.body, result.status);
}

/**
 * The gRPC side of the application: at startup it finds the controllers, compiles their handlers
 * once and hands their services to the `grpc-server` provider; for each call it opens the context,
 * runs the handler and turns its answer, its messages or its error into the reply.
 */
export class GrpcServer {
  #provider: GrpcServerProvider | undefined;
  #served = new Map<string, Served>();
  #address: GrpcAddress | undefined;

  /** The paths served, e.g. `/orders.v1.OrderService/GetOrder`. */
  get paths(): readonly string[] {
    return [...this.#served.keys()];
  }

  /** Where the server listens, once it does. */
  get address(): GrpcAddress | undefined {
    return this.#address;
  }

  /**
   * Compiles the handlers of every controller (or of `controllers`) and hands their services to
   * the attached `grpc-server` provider. The lifecycle does it when the application gets ready.
   * @throws {DeveloperError} `leyyo.grpc.no-server`, `leyyo.grpc.unknown-method`,
   * `leyyo.grpc.duplicate-method`, and the errors of `compileHandler`.
   */
  mount(
    options: CompileOptions & { readonly controllers?: readonly AnyClass[] } = {},
  ): GrpcServerProvider | undefined {
    const controllers = options.controllers ?? registry.classesBy(controllerDef);
    const server = provider.find(GrpcServerProvider);
    if (server === undefined) {
      if (controllers.length > 0) {
        throw setupError(
          'leyyo.grpc.no-server',
          'There are gRPC controllers but no gRPC server; attach one, e.g. GrpcJsServerProvider.create().attach()',
          { controllers: controllers.map((c) => c.name) },
        );
      }
      return undefined;
    }
    const compile = { ...options, joinScope: true };
    const services = new Map<string, { service: DescService; methods: DescMethod[] }>();
    for (const cls of controllers) {
      const [host] = registry.decoratorsOf(cls, { def: controllerDef });
      const service = host?.options as DescService;
      for (const entry of registry.decoratorsOf(cls, { def: methodDef })) {
        const member = entry.member ?? '';
        const target = `${cls.name}.${member}`;
        const method = this.#methodOf(service, entry.options as string, target);
        const path = `/${service.typeName}/${method.name}`;
        const other = this.#served.get(path);
        if (other !== undefined) {
          throw setupError(
            'leyyo.grpc.duplicate-method',
            `The method ${path} is served by both ${other.target} and ${target}`,
            { path, targets: [other.target, target] },
          );
        }
        this.#served.set(path, { method, plan: compileHandler(cls, member, compile), target });
        const found = services.get(service.typeName) ?? { service, methods: [] };
        found.methods.push(method);
        services.set(service.typeName, found);
      }
    }
    for (const { service, methods } of services.values()) {
      server.addService({
        service,
        methods,
        handle: (method, call) => this.#handle(method, call),
      });
    }
    this.#provider = server;
    logger.named('leyyo.grpc.GrpcServer').info('grpc server mounted', {
      provider: server.label,
      methods: this.#served.size,
    });
    return server;
  }

  /** Starts listening, once mounted; `undefined` without a provider. */
  async listen(): Promise<GrpcAddress | undefined> {
    if (this.#provider === undefined) {
      return undefined;
    }
    this.#address = await this.#provider.listen();
    logger.named('leyyo.grpc.GrpcServer').info('grpc server listening', { ...this.#address });
    return this.#address;
  }

  /** Stops taking calls and waits for the running ones. */
  async close(): Promise<void> {
    await this.#provider?.close();
    this.#provider = undefined;
    this.#address = undefined;
  }

  /** Forgets the handlers. Only for tests. */
  $testReset(): void {
    this.#provider = undefined;
    this.#served = new Map();
    this.#address = undefined;
  }

  /** The method of `service` that a handler serves. */
  #methodOf(service: DescService, name: string, target: string): DescMethod {
    const method = service.method[name];
    if (method === undefined) {
      throw setupError(
        'leyyo.grpc.unknown-method',
        `${target} serves '${name}', which ${service.typeName} does not have`,
        { service: service.typeName, method: name, target },
      );
    }
    return method;
  }

  /**
   * Runs the handler of a call in a context of its own, with the call fields written, and turns
   * its result into the reply: its answer, its messages (a stream) or its error.
   */
  async #handle(method: DescMethod, inbound: GrpcInbound): Promise<GrpcOutcome> {
    const path = `/${method.parent.typeName}/${method.name}`;
    const served = this.#served.get(path);
    const given = correlation.fromHeaders(inbound.metadata);
    const call: GrpcCall = {
      service: method.parent.typeName,
      method: method.name,
      path,
      metadata: inbound.metadata,
      signal: inbound.signal,
      ...(inbound.peer === undefined ? {} : { peer: inbound.peer }),
      ...(inbound.deadline === undefined ? {} : { deadline: inbound.deadline }),
    };
    return asl.run(
      'grpc',
      async (): Promise<GrpcOutcome> => {
        grpcCall.setAll({
          service: method.parent.typeName,
          method: method.name,
          type: TYPES[method.methodKind],
        });
        const outcome = await this.#run(served, method, inbound, call, path);
        if (!('stream' in outcome)) {
          grpcCall.set('status', outcome.ok ? 0 : outcome.failure.code);
        }
        return outcome;
      },
      given === undefined ? {} : { correlationId: given },
    );
  }

  async #run(
    served: Served | undefined,
    method: DescMethod,
    inbound: GrpcInbound,
    call: GrpcCall,
    path: string,
  ): Promise<GrpcOutcome> {
    if (served === undefined) {
      return this.#failed(setupError('leyyo.grpc.not-mounted', `${path} is not mounted`));
    }
    let local: HandlerContext | undefined;
    const result = await served.plan.invoke(inbound.messages ?? inbound.message, (ctx) => {
      local = ctx;
      ctx.setLocal(GRPC_CALL, call);
    });
    if (!result.ok) {
      return { ok: false, failure: grpcStatus.failureOf(result.body, result.status) };
    }
    const isStreaming =
      method.methodKind === 'server_streaming' || method.methodKind === 'bidi_streaming';
    const stream = local?.find(STREAM_OUTPUT);
    if (isStreaming !== (stream !== undefined)) {
      return this.#failed(
        setupError(
          'leyyo.grpc.wrong-answer',
          isStreaming
            ? `${served.target} serves the streaming ${path}; return an AsyncIterable (an async function*)`
            : `${served.target} serves ${path}, which answers once; return a message, not an AsyncIterable`,
          { path, target: served.target },
        ),
      );
    }
    if (stream !== undefined) {
      const within = asl.bind((fn: () => Promise<unknown>) => fn()) as Within;
      return { ok: true, stream: new OutputStream(stream, method, inbound.signal, within) };
    }
    try {
      return { ok: true, message: messageTool.restore(method.output, result.body) };
    } catch (e) {
      return this.#failed(e);
    }
  }

  #failed(thrown: unknown): GrpcOutcome {
    return { ok: false, failure: failureOf(thrown) };
  }
}

/** The gRPC server of the process. */
export const grpcServer = new GrpcServer();

/**
 * Puts the gRPC server into the lifecycle: the controllers are mounted and the server listens
 * when the application gets ready; it stops taking calls when the application drains.
 */
@Injectable()
export class GrpcServerHost {
  /** Mounts the controllers and starts listening. */
  @OnReady()
  async start(): Promise<void> {
    grpcServer.mount();
    await grpcServer.listen();
  }

  /** Waits for the running calls and closes the server. */
  @OnDrain()
  async stop(): Promise<void> {
    await grpcServer.close();
  }
}
