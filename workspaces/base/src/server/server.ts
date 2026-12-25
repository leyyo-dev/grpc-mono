import {
  type AnyClass,
  asl,
  callHandler,
  BaseError,
  builtin,
  CALL_REQUEST,
  callLanguage,
  errorTexts,
  type CallRequest,
  callEndpointTool,
  type CallEndpointInput,
  closing,
  compileHandler,
  type CompileOptions,
  container as globalContainer,
  containerOf,
  correlation,
  defineEndpoint,
  defineHost,
  DeveloperError,
  type HandlerPlan,
  type HookCall,
  Injectable,
  lazyFqnOf,
  lazyHost,
  type LazyEntryLike,
  type LazyHost,
  logger,
  nameOf,
  OnDrain,
  OnReady,
  OnServe,
  OnShutdown,
  propagation,
  callDeadline,
  provider,
  registry,
  ServiceUnavailableError,
  setupError,
  stereotypes,
  toErrorResult,
  type HandlerResult,
  token,
  testResets,
  timeLimits,
} from '@leyyo/core';
import { CallerWatch, type RunningCall } from './caller-watch.ts';
import { classOrigin } from './class-origin.ts';
import { isIP } from 'node:net';
import type { DescMethod, DescService, Message } from '@bufbuild/protobuf';
import { grpcMetrics } from '../metrics.ts';
import { messageTool } from '../wire/message.ts';
import { GRPC_INBOUND } from '../wire/inbound.ts';
import { grpcStatus, type GrpcFailure } from '../wire/status.ts';
import type { GrpcStream } from '../wire/stream.ts';
import { grpcCall } from './grpc-call.ctx.ts';
import { grpcApiOf, isRpcEntry, type RpcOptions } from '../contract/grpc-api.ts';
import { grpcContract, type GrpcContractView } from '../contract/grpc-contract.ts';
import { grpcErrorFilters } from './error-filters.ts';
import { grpcHealth } from './health.ts';
import { grpcReflection } from './reflection.ts';
import { grpcValidation } from './validation.ts';
import { unsecuredMethods } from './unsecured-methods.ts';
import { grpcServerAttachWatch } from './attach-watch.ts';
import {
  GrpcServerProvider,
  type GrpcAddress,
  type GrpcInbound,
  type GrpcOutcome,
  type GrpcServiceRoute,
} from './provider.ts';

const log = logger.named('leyyo.grpc.GrpcServer');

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
  /**
   * The address of the connection, as the library gives it (`127.0.0.1:5000`, `ipv4:...`, an
   * address alone); never one from a header. `CALL_REQUEST.peer` has it without the port.
   */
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

/**
 * The call as `CALL_REQUEST` of `@leyyo/core`: its metadata are the headers, so `@Authenticate`
 * and the caller middleware read them as on HTTP (`authorization: Bearer ...`).
 */
function requestOf(call: GrpcCall): CallRequest {
  // The peer is the connection's address, which no metadata can change: `ip` and `peer` alike.
  const ip = ipOf(call.peer);
  return { headers: call.metadata, query: {}, ...(ip === undefined ? {} : { ip, peer: ip }) };
}

/**
 * The address of a peer without its port: `127.0.0.1:5000`, `[::1]:5000`, `ipv4:10.0.0.1:5000`,
 * or an address alone (`10.0.0.1`, `::1`, as gRPC-Web gives it); `undefined` for a peer that is no
 * address (a Unix socket).
 */
function ipOf(peer: string | undefined): string | undefined {
  if (peer !== undefined && isIP(peer) !== 0) {
    return peer;
  }
  const found = /^(?:ipv[46]:)?(?:\[([^\]]+)\]|([^:[\]]+)):\d+$/.exec(peer ?? '');
  return found?.[1] ?? found?.[2];
}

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

const controllerDef = builtin('leyyo.grpc.GrpcController', () =>
  defineHost<DescService | AnyClass>({
    fqn: 'leyyo.grpc.GrpcController',
    context: 'grpc',
    stereotype: 'grpc-controller',
    validate: (service) => {
      const isContract = typeof service === 'function' && grpcApiOf(service) !== undefined;
      if (!isContract && (service as Partial<DescService> | undefined)?.kind !== 'service') {
        throw setupError(
          'leyyo.grpc.invalid-service',
          '@GrpcController takes the generated service or a contract, e.g. @GrpcController(OrderService)',
          {
            hint: '@GrpcController serves the methods of one gRPC service, described by the service descriptor protobuf-es generates from the .proto.',
            fix: 'Pass the generated service, not its schema, a message or a string: @GrpcController(OrderService), with OrderService imported from the *_pb.ts file protobuf-es generated; or a code-first contract, a class with @GrpcApi: @GrpcController(OrderApi).',
          },
        );
      }
    },
  }),
);

/** Options of `@GrpcMethod`. */
export interface GrpcMethodOptions {
  /**
   * Of a bidi method only: the handler is called once per request, each in a context of its own
   * (`asl.fork`, leyyo rule `ctx.9.5`), and what it returns (an answer, an `AsyncIterable` of
   * them, or nothing) goes to the stream of answers.
   */
  readonly each?: boolean;
}

/** `@GrpcMethod` as it is kept. */
interface GrpcMethodSpec extends GrpcMethodOptions {
  readonly name: string;
}

const methodDef = builtin('leyyo.grpc.GrpcMethod', () =>
  defineEndpoint<GrpcMethodSpec>({
    fqn: 'leyyo.grpc.GrpcMethod',
    context: 'grpc',
    // Proto first: the .proto types the requests and the answers; the server decodes the messages
    // and restores the answers by their schema (common-145).
    typedBySchema: true,
    validate: ({ name }) => {
      if (!/^[a-z][A-Za-z0-9]*$/.test(name)) {
        throw setupError(
          'leyyo.grpc.invalid-method',
          `@GrpcMethod takes the method's name in the generated service, e.g. 'getOrder': '${name}'`,
          {
            method: name,
            hint: "@GrpcMethod names the method as the generated service has it: lowerCamelCase ('getOrder' for rpc GetOrder).",
            fix: "Write the method's name in lowerCamelCase, e.g. @GrpcMethod('getOrder'), as it appears in OrderService.method.",
          },
        );
      }
    },
  }),
);

/**
 * A class whose methods serve the methods of a gRPC service: `@GrpcController(OrderService)`,
 * with the service generated from the `.proto` (protobuf-es), its methods marked `@GrpcMethod`;
 * or `@GrpcController(OrderApi)` with a code-first contract it extends, whose `@Rpc` methods it
 * overrides and whose handlers take and give DTOs. Controllers are injectable.
 */
export const GrpcController = controllerDef.factory((service: DescService | AnyClass) => {
  const decorate = controllerDef.decorate(service);
  const decorateFrom: typeof decorate = (value, context) => {
    if (typeof value === 'function') {
      classOrigin.record(value, decorateFrom);
    }
    decorate(value, context);
  };
  return decorateFrom;
});

/**
 * Serves a method of the controller's service, by its name in the generated service
 * (`@GrpcMethod('getOrder')` for `rpc GetOrder`). A unary or client-streaming handler returns the
 * answer (a message or its init shape); a server-streaming or bidi one returns the messages as
 * an `AsyncIterable` (an `async function*`). A client-streaming or bidi handler takes the
 * requests as an `AsyncIterable`, the others the request.
 */
export const GrpcMethod = methodDef.factory((name: string, options: GrpcMethodOptions = {}) =>
  methodDef.decorate({ ...options, name }),
);

/** A served method and its compiled handler. */
interface Served {
  readonly method: DescMethod;
  readonly plan: HandlerPlan;
  readonly target: string;
  /** Marks the method's endpoint used on the hub (`callEndpointTool`). */
  readonly observed: () => void;
  /** The code-first contract: its messages become DTO data and back. */
  readonly view: GrpcContractView | undefined;
  /** The handler is called once per request of a bidi method, each in its own context. */
  readonly isEach: boolean;
  /**
   * The developer error the method is closed with (no security, `unsecuredMethods`); every call
   * answers it.
   */
  readonly closed: DeveloperError | undefined;
}

/** Options of `grpcServer.lazy`, read at start without importing the controller's class. */
export interface GrpcLazyOptions {
  /**
   * The service the controller serves, as its `@GrpcController` takes it: the generated service
   * (`OrderService` of the `*_pb.ts` file) or a code-first contract (a class with `@GrpcApi`). It
   * is imported at start, since the provider needs its schema to serve it; its module holds no
   * handler, so the controller's class and what it imports stay unloaded.
   */
  readonly service: DescService | AnyClass;
  /**
   * The methods the controller serves, by their names in the generated service (lowerCamelCase,
   * as `@GrpcMethod` takes them); every method of the service when left out.
   */
  readonly methods?: readonly string[];
}

/**
 * A lazy controller, its class loaded on the first call of one of its methods: declared with
 * `grpcServer.lazy`.
 */
interface LazyController {
  readonly options: GrpcLazyOptions;
  readonly host: LazyHost<ReadonlyMap<string, Served>>;
  /** The paths it serves, from `options` at the mount; its class must serve exactly them. */
  paths: readonly string[];
  /** The compile options and the provider's tech of the mount, used when the class loads. */
  compile: CompileOptions;
  tech: string;
}

/** A method of a lazy controller, routed at start; its handler is compiled when its class loads. */
interface LazyServed {
  readonly method: DescMethod;
  /** The FQN of the lazy controller. */
  readonly target: string;
  readonly lazy: LazyController;
}

/** A served method: compiled, or of a lazy controller not loaded yet. */
type Mounted = Served | LazyServed;

/**
 * The items of a stream, each made another way as it comes.
 * @yields {R} each item of `source` through `fn`.
 */
async function* mapStream<T, R>(
  source: AsyncIterable<T>,
  fn: (item: T) => R | Promise<R>,
): AsyncIterable<R> {
  for await (const item of source) {
    yield await fn(item);
  }
}

/** Runs `fn` in the context of the call. */
type Within = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * The messages of a streaming handler as the provider writes them. `plan.invoke` gives them as a
 * stream that runs in the call's context, each one through the output pipeline (plain data, as a
 * unary answer); each is made a message of the method's output again. An error of the handler
 * ends the stream with its failure (the core logs it); the client's cancel or a passed deadline
 * stops the handler (`return`), which ends the call.
 */
class OutputStream implements GrpcStream {
  failure: GrpcFailure | undefined;
  private readonly _source: AsyncIterable<unknown>;
  private readonly _method: DescMethod;
  private readonly _signal: AbortSignal;
  private readonly _within: Within;
  private readonly _ended: (code: number) => void;
  private readonly _view: GrpcContractView | undefined;

  constructor(
    source: AsyncIterable<unknown>,
    method: DescMethod,
    signal: AbortSignal,
    within: Within,
    ended: (code: number) => void,
    view?: GrpcContractView,
  ) {
    this._view = view;
    this._source = source;
    this._method = method;
    this._signal = signal;
    this._within = within;
    this._ended = ended;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Message> {
    const iterator = this._source[Symbol.asyncIterator]();
    let isDone = false;
    try {
      while (!this._signal.aborted) {
        let message: Message;
        // Only the handler's errors end the stream with a failure; an error the provider throws
        // in (a destroyed stream) stops the handler below.
        try {
          const next = await iterator.next();
          if (next.done === true) {
            isDone = true;
            return;
          }
          message =
            this._view === undefined
              ? messageTool.restore(this._method.output, next.value)
              : this._view.fromPlain(this._method.output, next.value);
        } catch (e) {
          isDone = true;
          this.failure = await this._within(() => Promise.resolve(failureOf(e, false)));
          return;
        }
        yield message;
      }
    } finally {
      if (!isDone) {
        // The handler's own clean-up (its `finally`) may fail while it stops; the call is over
        // by then, so the error is only logged and never escapes to the provider.
        try {
          await iterator.return?.();
        } catch (e) {
          log.error('grpc stream failed to stop', e, {
            service: this._method.parent.typeName,
            method: this._method.name,
          });
        }
      }
      const code = this.failure?.code ?? (isDone ? 0 : 1);
      this._ended(code);
      await this._within(() => {
        grpcCall.set('status', code);
        return Promise.resolve();
      });
    }
  }
}

/**
 * The answers of a bidi method whose handler is called once per request (`each`): every request
 * runs in a fork of the call's context, its answers (one, a stream of them, or none) go out in
 * order; an error ends the call with its failure.
 */
class EachStream implements GrpcStream {
  failure: GrpcFailure | undefined;
  private readonly _served: Served;
  private readonly _method: DescMethod;
  private readonly _inbound: GrpcInbound;
  private readonly _call: GrpcCall;
  private readonly _within: Within;
  private readonly _ended: (code: number) => void;
  private readonly _caller: CallerWatch;

  constructor(
    served: Served,
    method: DescMethod,
    inbound: GrpcInbound,
    call: GrpcCall,
    within: Within,
    ended: (code: number) => void,
    caller: CallerWatch,
  ) {
    this._caller = caller;
    this._served = served;
    this._method = method;
    this._inbound = inbound;
    this._call = call;
    this._within = within;
    this._ended = ended;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Message> {
    const view = this._served.view;
    const restore = (body: unknown): Message =>
      view === undefined
        ? messageTool.restore(this._method.output, body)
        : view.fromPlain(this._method.output, body);
    try {
      for await (const message of this._inbound.messages ?? []) {
        if (this._inbound.signal.aborted) {
          break;
        }
        if (view === undefined || view.isBound) {
          await grpcValidation.check(this._method.input, message);
        }
        const input = view === undefined ? message : view.toPlain(message);
        let running: RunningCall | undefined;
        try {
          // The language its middleware set lives in the fork; the failure names it.
          const [result, locale] = await this._within(() =>
            asl.fork('grpc', async () => {
              const invoked = await this._served.plan.invoke(input, (ctx) => {
                running = ctx.$leyyo;
                this._caller.follow(running);
                ctx.setLocal(GRPC_CALL, this._call);
                ctx.setLocal(CALL_REQUEST, requestOf(this._call));
              });
              return [invoked, localeOf()] as const;
            }),
          );
          if (!result.ok) {
            this.failure = filtered(result, locale, this._served.plan);
            return;
          }
          if (result.stream !== undefined) {
            for await (const item of result.stream) {
              yield restore(item);
            }
          } else if (result.body !== undefined) {
            yield restore(result.body);
          }
        } finally {
          if (running !== undefined) {
            this._caller.release(running);
          }
        }
      }
    } catch (e) {
      this.failure = await this._within(() =>
        Promise.resolve(failureOf(e, true, this._served.plan)),
      );
    } finally {
      const code = this.failure?.code ?? 0;
      this._ended(code);
      await this._within(() => {
        grpcCall.set('status', code);
        return Promise.resolve();
      });
    }
  }
}

/**
 * The failure of an error thrown in the call's context; logged when it is the server's (5xx) and
 * the core has not logged it.
 */
function failureOf(thrown: unknown, shouldLog: boolean, plan?: HandlerPlan): GrpcFailure {
  const result = toErrorResult(thrown, asl.correlationId);
  if (result.ok) {
    return { code: 13, message: 'internal error', details: [] };
  }
  if (shouldLog && result.status >= 500) {
    log.error('grpc call failed', result.error, {
      service: grpcCall.service,
      method: grpcCall.method,
    });
  }
  return filtered(result, localeOf(), plan);
}

/**
 * The failure of an error result through the error filters: those of `plan`'s method and
 * controller, then `grpcErrorFilters`; the standard failure when none answers.
 */
function filtered(
  result: Extract<HandlerResult, { ok: false }>,
  locale: string | undefined,
  plan?: HandlerPlan,
): GrpcFailure {
  const standard = grpcStatus.failureOf(result.body, result.status, locale);
  const own = plan === undefined ? [] : grpcErrorFilters.ofMethod(plan.host, plan.member);
  return grpcErrorFilters.answer({ error: result.error, body: result.body, standard }, own);
}

/**
 * The locale of the call's error texts, for the `google.rpc.LocalizedMessage` of a failure: the
 * tag the language policy of leyyo/core accepted (`callLanguage.locale`: `pt` by default, `pt-BR`
 * with `@leyyo/i18n-locale`); `undefined` when the process has no error texts (the messages are
 * the default ones then).
 */
function localeOf(): string | undefined {
  return errorTexts.source === undefined ? undefined : callLanguage.locale;
}

/**
 * The response headers of a successful call: `content-language`, the locale of a call that set a
 * language of its own (`callLanguage.given`: the caller middleware found one in
 * `accept-language`), whose texts its answer carries; none otherwise. The rule every Leyyo
 * transport follows for `Content-Language`; a failure names its locale in its
 * `google.rpc.LocalizedMessage` instead.
 */
function metadataOf(): Readonly<Record<string, string>> | undefined {
  return callLanguage.given === undefined ? undefined : { 'content-language': callLanguage.locale };
}
/**
 * The gRPC side of the application: at startup it finds the controllers, compiles their handlers
 * once and hands their services to the `grpc-server` provider; for each call it opens the context,
 * runs the handler and turns its answer, its messages or its error into the reply.
 */
export interface GrpcServer {
  /** The paths served, e.g. `/orders.v1.OrderService/GetOrder`. */
  readonly paths: readonly string[];
  /**
   * The services of the controllers as routes, once mounted (not health and reflection): another
   * transport serves them too (`@leyyo/grpc-web` over the HTTP server).
   */
  readonly routes: readonly GrpcServiceRoute[];
  /** Where the server listens, once it does. */
  readonly address: GrpcAddress | undefined;
  /**
   * Compiles the handlers of the controllers (`controllers`, or else every `@GrpcController` class
   * of `container`, the global one by default) and hands their services to the attached
   * `grpc-server` provider. The lifecycle does it when the application gets ready, with the
   * container of the application, so an application with its own `classes` mounts only its own.
   * Its lazy controllers (`lazy`) are routed from their declarations, importing nothing, and load
   * into that container when their first call comes.
   * @throws {DeveloperError} `leyyo.grpc.no-server`, `leyyo.grpc.unknown-method`,
   * `leyyo.grpc.duplicate-method`, and the errors of `compileHandler`; for a lazy controller
   * `leyyo.grpc.invalid-service`, `leyyo.grpc.no-methods` and `leyyo.grpc.lazy-without-unit`.
   */
  mount(
    options?: CompileOptions & { readonly controllers?: readonly AnyClass[] },
  ): GrpcServerProvider | undefined;
  /**
   * Declares a lazy controller: a controller known by the FQN of its class (or its `lazyEntry`
   * handle), the entry of a unit that imports its file. Its service is served from the start, from
   * `options.service`; the class is imported, and its handlers compiled, on the first call of one
   * of its methods. Calls during the load share it; a failed load fails the call with `INTERNAL`
   * and the next call loads again.
   * ```ts
   * grpcServer.lazy('velo.reports.ReportGrpc', { service: ReportService });
   * ```
   * @throws {DeveloperError} `leyyo.grpc.invalid-controller` for a malformed FQN,
   * `leyyo.grpc.no-methods` for an empty `methods`, `leyyo.grpc.duplicate-controller` for an FQN
   * declared twice, and `leyyo.grpc.lazy-after-start` once the server was mounted.
   */
  lazy(entry: LazyEntryLike, options: GrpcLazyOptions): void;
  /**
   * Starts listening, once mounted; `undefined` without a provider. The provider listens once: a
   * second call while it starts, or after it listens, gets the same start; a failed start is
   * forgotten, so the next call tries again.
   */
  listen(): Promise<GrpcAddress | undefined>;
  /**
   * Stops taking calls and waits for the running ones within the caller's budget, then forgets the
   * handlers and routes. If a pending listen outlasts its share, cleanup also closes a late bind.
   */
  close(timeoutMs?: number): Promise<void>;
  /** Forgets the handlers. Only for tests. */
  $testReset(): void;
}

class GrpcServerImpl implements GrpcServer {
  private _provider: GrpcServerProvider | undefined;
  private _served = new Map<string, Mounted>();
  /** The lazy controllers declared (`lazy`), by FQN; mounted with the others. */
  private _lazy = new Map<string, LazyController>();
  /** Whether `mount` ran; a lazy controller declared later would never be called. */
  private _isMounted = false;
  private _routes: GrpcServiceRoute[] = [];
  private _address: GrpcAddress | undefined;
  /** The start of the provider, while it runs or once it listens; see `listen`. */
  private _listening: Promise<GrpcAddress> | undefined;
  // Aborted when the server starts to close: the health service answers NOT_SERVING from then on.
  private _closing = new AbortController();
  private _providerCloses = new WeakMap<GrpcServerProvider, Promise<void>>();

  constructor() {
    // A hub attached after the mount reads the served methods again; without one nothing is read.
    callEndpointTool.registerSource('grpc', 'server', () => this._endpoints());
  }

  get paths(): readonly string[] {
    return [...this._served.keys()];
  }

  get routes(): readonly GrpcServiceRoute[] {
    return this._routes;
  }

  get address(): GrpcAddress | undefined {
    return this._address;
  }

  lazy(entry: LazyEntryLike, options: GrpcLazyOptions): void {
    const host = this._lazyHost(entry);
    const fqn = host.fqn;
    if (options.methods?.length === 0) {
      throw this._noMethods(fqn);
    }
    if (this._isMounted) {
      throw new DeveloperError(
        'leyyo.grpc.lazy-after-start',
        `The lazy controller ${fqn} is declared after the gRPC server was mounted`,
        {
          controller: fqn,
          hint: 'The services are handed to the provider when the server mounts; a lazy controller declared later would never be called.',
          fix: `Call grpcServer.lazy('${fqn}', { service }) where the units are defined, before the application starts.`,
        },
      );
    }
    if (this._lazy.has(fqn)) {
      throw new DeveloperError(
        'leyyo.grpc.duplicate-controller',
        `The lazy controller ${fqn} is declared twice`,
        {
          controller: fqn,
          hint: 'A lazy controller is known by its FQN and its methods are routed once, so it is declared once.',
          fix: `Declare ${fqn} once with grpcServer.lazy('${fqn}', { service }).`,
        },
      );
    }
    this._lazy.set(fqn, { options, host, paths: [], compile: {}, tech: '' });
  }

  mount(
    options: CompileOptions & { readonly controllers?: readonly AnyClass[] } = {},
  ): GrpcServerProvider | undefined {
    this._isMounted = true;
    const given =
      options.controllers ?? (options.container ?? globalContainer).classesBy(controllerDef);
    // A lazy controller's class imported before the start (by other code) stays lazy: it is
    // compiled when its first call comes, as declared.
    const controllers = given.filter((cls) => !this._lazy.has(nameOf(cls)));
    const server = provider.find(GrpcServerProvider);
    if (server === undefined) {
      if (controllers.length > 0 || this._lazy.size > 0) {
        throw setupError(
          'leyyo.grpc.no-server',
          'There are gRPC controllers but no gRPC server; attach one, e.g. GrpcJsServerProvider.create().attach()',
          {
            controllers: [...controllers.map((c) => c.name), ...this._lazy.keys()],
            hint: 'Controllers are served by the provider of the grpc-server area (grpc-js or Connect); without one nothing listens.',
            fix: 'Install a provider package and set it up once at the start of the application:\nGrpcJsServerProvider.create().grpc({ port: 50052 }).attach(); (@leyyo/grpc-grpcjs)\nConnectServerProvider.create().grpc({ port: 50052 }).attach(); (@leyyo/grpc-connect)',
          },
        );
      }
      return undefined;
    }
    if (this._providerCloses.has(server)) {
      throw new ServiceUnavailableError({ provider: server.label });
    }
    const compile = { ...options, joinScope: true };
    const services = new Map<string, { service: DescService; methods: DescMethod[] }>();
    const add = (path: string, mounted: Mounted): void => {
      const other = this._served.get(path);
      if (other !== undefined) {
        throw setupError(
          'leyyo.grpc.duplicate-method',
          `The method ${path} is served by both ${other.target} and ${mounted.target}`,
          {
            path,
            targets: [other.target, mounted.target],
            hint: 'Each gRPC method is served by exactly one handler; with two the server could not pick one.',
            fix: `Keep @GrpcMethod for ${path} on one of ${other.target} and ${mounted.target}; remove it from the other, or point it at another method of the service.`,
          },
        );
      }
      this._served.set(path, mounted);
      const service = mounted.method.parent;
      const found = services.get(service.typeName) ?? { service, methods: [] };
      found.methods.push(mounted.method);
      services.set(service.typeName, found);
    };
    for (const cls of controllers) {
      for (const [path, served] of this._compileController(cls, compile, server.tech)) {
        add(path, served);
      }
    }
    // The lazy controllers: routed from their declarations, importing nothing.
    for (const [fqn, declared] of this._lazy) {
      declared.host.check();
      declared.compile = compile;
      declared.tech = server.tech;
      const methods = this._lazyMethodsOf(fqn, declared.options);
      declared.paths = methods.map((m) => `/${m.parent.typeName}/${m.name}`);
      for (const method of methods) {
        callEndpointTool.declare(this._endpointOf(method, server.tech));
        add(`/${method.parent.typeName}/${method.name}`, { method, target: fqn, lazy: declared });
      }
    }
    for (const { service, methods } of services.values()) {
      const route: GrpcServiceRoute = {
        service,
        methods,
        handle: (method, call) => this._handle(method, call),
      };
      this._routes.push(route);
      server.addService(route);
    }
    this._closing = new AbortController();
    const health = grpcHealth.route({
      isMounted: (name) => services.has(name) || name === health.service.typeName,
      closing: this._closing.signal,
    });
    // A controller of its own for the health service wins over the built-in one.
    if (server.health && !services.has(health.service.typeName)) {
      server.addService(health);
    }
    if (server.reflection) {
      const served = [...[...services.values()].map((s) => s.service)];
      if (server.health && !services.has(health.service.typeName)) {
        served.push(health.service);
      }
      const routes = grpcReflection.routes({ services: () => reflected });
      const reflected = [...served, ...routes.map((r) => r.service)];
      for (const route of routes) {
        server.addService(route);
      }
    }
    this._provider = server;
    log.info('grpc server mounted', {
      provider: server.label,
      methods: this._served.size,
    });
    return server;
  }

  listen(): Promise<GrpcAddress | undefined> {
    const server = this._provider;
    if (server === undefined) {
      return Promise.resolve(undefined);
    }
    if (this._providerCloses.has(server)) {
      return Promise.reject(new ServiceUnavailableError({ provider: server.label }));
    }
    if (this._listening !== undefined) {
      return this._listening;
    }
    const listening = server.listen().then(
      (address) => {
        if (this._listening === listening) {
          this._address = address;
          log.info('grpc server listening', { ...address });
        }
        return address;
      },
      (e: unknown) => {
        if (this._listening === listening) {
          this._listening = undefined;
        }
        throw e;
      },
    );
    this._listening = listening;
    return listening;
  }

  async close(timeoutMs?: number): Promise<void> {
    const closingMount = this._closing;
    closingMount.abort();
    const server = this._provider;
    if (server === undefined) {
      return;
    }
    const explicit = timeoutMs !== undefined && Number.isFinite(timeoutMs) ? timeoutMs : undefined;
    const budget = explicit === undefined ? server.drainTimeoutMs + 1000 : Math.max(0, explicit);
    let pending = this._providerCloses.get(server);
    if (pending === undefined) {
      const listening = this._listening;
      this._listening = undefined;
      const providerCloses = this._providerCloses;
      pending = this._closeProvider(server, listening, budget, explicit).finally(() => {
        providerCloses.delete(server);
      });
      providerCloses.set(server, pending);
    }
    try {
      if (await timeLimits.outlasts(pending, budget)) {
        log.warn('grpc server close did not finish in time', {
          provider: server.label,
          timeoutMs: budget,
        });
        void pending.catch((e: unknown) => {
          log.warn('grpc server close failed after its deadline', e, { provider: server.label });
        });
        return;
      }
      await pending;
    } finally {
      if (this._provider === server && this._closing === closingMount) {
        this._provider = undefined;
        this._address = undefined;
        this._served = new Map();
        this._routes = [];
      }
    }
  }

  private async _closeProvider(
    server: GrpcServerProvider,
    listening: Promise<GrpcAddress> | undefined,
    budget: number,
    explicit: number | undefined,
  ): Promise<void> {
    const started = performance.now();
    const isLate = listening !== undefined && (await timeLimits.outlasts(listening, budget / 2));
    if (isLate) {
      const about = { provider: server.label };
      const forceClose = (): Promise<void> => closing.quietly(() => server.close(0), about);
      const lateClose = listening.then(forceClose, () => undefined);
      await Promise.all([forceClose(), lateClose]);
      return;
    }
    const remaining = Math.max(0, budget - (performance.now() - started));
    const drain = remaining - Math.min(1000, remaining / 10);
    await server.close(explicit === undefined ? undefined : drain);
  }

  $testReset(): void {
    this._lazy = new Map();
    this._isMounted = false;
    this._closing = new AbortController();
    this._providerCloses = new WeakMap();
    this._provider = undefined;
    this._listening = undefined;
    this._served = new Map();
    this._routes = [];
    this._address = undefined;
  }

  /**
   * Compiles the handlers of a controller class: its methods by their paths.
   * @throws {DeveloperError} `leyyo.grpc.unknown-method`, `leyyo.grpc.each-not-bidi`, and the
   * errors of `compileHandler`.
   */
  private _compileController(
    cls: AnyClass,
    compile: CompileOptions,
    tech: string,
  ): Map<string, Served> {
    const [host] = registry.decoratorsOf(cls, { def: controllerDef });
    const given = host?.options as DescService | AnyClass;
    const view = typeof given === 'function' ? grpcContract.viewOf(given) : undefined;
    const service = view?.service ?? (given as DescService);
    const methodEntries =
      view === undefined
        ? registry.decoratorsOf(cls, { def: methodDef })
        : registry
            .decoratorsOf(cls)
            .filter((e) => e.member !== undefined && isRpcEntry(e))
            .map((e) => ({
              ...e,
              options: { name: e.member ?? '', each: (e.options as RpcOptions).each === true },
            }));
    const compiled = new Map<string, Served>();
    for (const entry of methodEntries) {
      const member = entry.member ?? '';
      const target = `${cls.name}.${member}`;
      const spec = entry.options as GrpcMethodSpec;
      const method = this._methodOf(service, spec.name, target);
      if (spec.each === true && method.methodKind !== 'bidi_streaming') {
        throw setupError(
          'leyyo.grpc.each-not-bidi',
          `${target} asks for a call per request (each), but ${method.name} is not a bidi method`,
          {
            target,
            method: method.name,
            hint: 'A handler called once per request answers each one on its own; only a bidi method has requests and answers as two streams.',
            fix: `Remove each from ${target}, or make ${method.name} a bidi method (stream on both sides).`,
          },
        );
      }
      const path = `/${service.typeName}/${method.name}`;
      // The method as a call endpoint on the hub: its template, never the address.
      const endpoint = this._endpointOf(method, tech);
      callEndpointTool.declare(endpoint);
      // A client or bidi stream reaches the handler as an async iterable; each request is
      // checked by @Input as it is read. A bidi method with `each` is called per request.
      const plan = compileHandler(cls, member, {
        ...compile,
        streamInput:
          method.methodKind === 'client_streaming' ||
          (method.methodKind === 'bidi_streaming' && spec.each !== true),
      });
      const served: Served = {
        method,
        plan,
        closed: unsecuredMethods.check({ cls, member, path, plan }),
        target,
        observed: callEndpointTool.observer(endpoint),
        view,
        isEach: spec.each === true,
      };
      const other = compiled.get(path);
      if (other !== undefined) {
        throw setupError(
          'leyyo.grpc.duplicate-method',
          `The method ${path} is served by both ${other.target} and ${target}`,
          {
            path,
            targets: [other.target, target],
            hint: 'Each gRPC method is served by exactly one handler; with two the server could not pick one.',
            fix: `Keep @GrpcMethod for ${path} on one of ${other.target} and ${target}; remove it from the other, or point it at another method of the service.`,
          },
        );
      }
      compiled.set(path, served);
    }
    return compiled;
  }

  /** The call endpoint of a method on the hub: its template, never the address. */
  private _endpointOf(method: DescMethod, tech: string): CallEndpointInput {
    return {
      area: 'grpc',
      tech,
      role: 'server',
      target: `${method.parent.typeName}/${method.name}`,
    };
  }

  /**
   * The served methods as call endpoints, read by `callEndpointTool` when the hub gets its
   * transport after the mount (leyyo/common-mono `docs/hooks.md`, section 9): from the methods the
   * server keeps to route its calls, never a list of its own.
   */
  private _endpoints(): CallEndpointInput[] {
    const tech = this._provider?.tech;
    if (tech === undefined) {
      return [];
    }
    return [...this._served.values()].map((m) => this._endpointOf(m.method, tech));
  }

  /**
   * The methods a lazy controller serves, from its declaration: those `methods` names, else every
   * method of its service.
   * @throws {DeveloperError} `leyyo.grpc.invalid-service`, `leyyo.grpc.unknown-method`,
   * `leyyo.grpc.no-methods`.
   */
  private _lazyMethodsOf(fqn: string, options: GrpcLazyOptions): DescMethod[] {
    const service = this._serviceOf(options.service, fqn);
    const methods =
      options.methods === undefined
        ? service.methods
        : options.methods.map((name) => this._methodOf(service, name, fqn));
    if (methods.length === 0) {
      throw this._noMethods(fqn);
    }
    return methods;
  }

  /**
   * The service of a lazy controller's declaration: the generated service, or that of a code-first
   * contract.
   * @throws {DeveloperError} `leyyo.grpc.invalid-service`.
   */
  private _serviceOf(given: DescService | AnyClass, fqn: string): DescService {
    if (typeof given === 'function' && grpcApiOf(given) !== undefined) {
      return grpcContract.viewOf(given).service;
    }
    if ((given as Partial<DescService> | undefined)?.kind !== 'service') {
      throw setupError(
        'leyyo.grpc.invalid-service',
        `grpcServer.lazy takes the generated service or a contract as the service of ${fqn}`,
        {
          controller: fqn,
          hint: 'A lazy controller is served from the start, before its class is loaded, so its declaration names the service its @GrpcController serves.',
          fix: `grpcServer.lazy('${fqn}', { service: OrderService }), with OrderService imported from the *_pb.ts file protobuf-es generated, or a code-first contract (a class with @GrpcApi).`,
        },
      );
    }
    return given as DescService;
  }

  /** The error of a lazy controller that serves no method. */
  private _noMethods(fqn: string): DeveloperError {
    return setupError('leyyo.grpc.no-methods', `The lazy controller ${fqn} serves no method`, {
      controller: fqn,
      hint: 'A lazy controller is routed the methods of its declaration from the start; without one it would never be called.',
      fix: `Leave methods out to serve every method of the service, or name them: grpcServer.lazy('${fqn}', { service, methods: ['getOrder'] }).`,
    });
  }

  /**
   * The declaration of a lazy controller through `lazyHost` of `@leyyo/core`, with the server's
   * errors.
   * @throws {DeveloperError} `leyyo.grpc.invalid-controller` for a malformed FQN.
   */
  private _lazyHost(entry: LazyEntryLike): LazyHost<ReadonlyMap<string, Served>> {
    return lazyHost<ReadonlyMap<string, Served>>(entry, {
      errors: {
        invalid: (controller) =>
          new DeveloperError(
            'leyyo.grpc.invalid-controller',
            `Invalid FQN of a lazy gRPC controller: ${controller}`,
            {
              controller,
              hint: 'A lazy controller is known by the FQN of its class, the entry of a unit that imports its file; the FQN is a dotted name.',
              fix: "grpcServer.lazy('velo.reports.ReportGrpc', { service: ReportService }), with @Fqn('velo.reports.ReportGrpc') on the class.",
            },
          ),
        unlisted: (controller) =>
          setupError(
            'leyyo.grpc.lazy-without-unit',
            `The lazy gRPC controller ${controller} is the entry of no unit`,
            {
              controller,
              hint: 'A lazy controller is imported through the catalog of @leyyo/core, which finds its file by the entry of a unit; no defined unit lists the FQN.',
              fix: `defineUnit('velo.reports.ReportsUnit', { entries: { '${controller}': () => import('./report.grpc.ts') } });\nand check both FQNs for a typo.`,
            },
          ),
        loadFailed: (e, controller) =>
          DeveloperError.from(e, `The lazy gRPC controller ${controller} could not be loaded`, {
            $code: 'leyyo.grpc.lazy-load-failed',
            controller,
            hint: 'A lazy controller is imported through the entry of its unit when the first call of its methods comes; the import failed (a missing module, an error at its top level, a dependency of the unit). The call fails with INTERNAL and the next one loads again.',
            fix: `Check the entry of ${controller} in its unit: entries: { '${controller}': () => import('./report.grpc.ts') }, and that the module loads on its own.`,
          }),
      },
      prepare: (target, controller) => this._compileLazy(target, controller),
      onLoaded: (_loaded, loadMs) => {
        log.info('lazy grpc controller loaded', { controller: lazyFqnOf(entry), loadMs });
      },
    });
  }

  /**
   * Checks that the class the catalog gave for a lazy controller is a controller of its declared
   * service and methods, and compiles its handlers.
   * @throws {DeveloperError} `leyyo.grpc.lazy-not-a-controller`, `leyyo.grpc.lazy-methods-mismatch`,
   * and the errors of `_compileController`.
   */
  private _compileLazy(target: object, fqn: string): ReadonlyMap<string, Served> {
    const declared = this._lazy.get(fqn);
    const cls = target as AnyClass;
    if (
      typeof target !== 'function' ||
      !registry.has(cls, controllerDef) ||
      declared === undefined
    ) {
      throw new DeveloperError(
        'leyyo.grpc.lazy-not-a-controller',
        `The lazy gRPC controller ${fqn} is not a class of @GrpcController`,
        {
          controller: fqn,
          hint: 'The FQN of a lazy controller names its controller class; the catalog gave a target with that FQN which is no controller.',
          fix: `@Fqn('${fqn}')\n@GrpcController(ReportService)\nexport class ReportGrpc { @GrpcMethod('getReport') getReport(input: GetReportRequest) { ... } }`,
        },
      );
    }
    const compiled = this._compileController(cls, declared.compile, declared.tech);
    const unserved = declared.paths.filter((p) => !compiled.has(p));
    const undeclared = [...compiled.keys()].filter((p) => !declared.paths.includes(p));
    if (unserved.length > 0 || undeclared.length > 0) {
      throw new DeveloperError(
        'leyyo.grpc.lazy-methods-mismatch',
        `The methods of the lazy gRPC controller ${fqn} differ from those of its class`,
        {
          controller: fqn,
          unserved,
          undeclared,
          hint: 'A lazy controller is routed the methods of grpcServer.lazy from the start, before its class is loaded; its class serves each of them, of the same service, and no other (another one would never be called).',
          fix: `Declare exactly the methods of its @GrpcController class: grpcServer.lazy('${fqn}', { service, methods: [...] }), with the service of its @GrpcController.`,
        },
      );
    }
    return compiled;
  }

  /** The method of `service` that a handler serves. */
  private _methodOf(service: DescService, name: string, target: string): DescMethod {
    const method = service.method[name];
    if (method === undefined) {
      throw setupError(
        'leyyo.grpc.unknown-method',
        `${target} serves '${name}', which ${service.typeName} does not have`,
        {
          service: service.typeName,
          method: name,
          target,
          hint: `@GrpcMethod names a method of the service of its @GrpcController (${service.typeName}).`,
          fix: `Use a method name of ${service.typeName} in lowerCamelCase (see ${service.typeName}.method), or move ${target} to the controller of the service that has it; regenerate the code when the .proto changed.`,
        },
      );
    }
    return method;
  }

  /**
   * Runs the handler of a call in a context of its own, with the call fields written, and turns
   * its result into the reply: its answer, its messages (a stream) or its error.
   */
  private async _handle(method: DescMethod, inbound: GrpcInbound): Promise<GrpcOutcome> {
    const started = performance.now();
    let caller: CallerWatch | undefined;
    const handled = (code: number): void => {
      caller?.end();
      grpcMetrics.handled(
        method.parent.typeName,
        method.name,
        grpcStatus.nameOf(code),
        (performance.now() - started) / 1_000,
      );
    };
    const path = `/${method.parent.typeName}/${method.name}`;
    const served = this._served.get(path);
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
        // The caller's trace context always; the fields another service propagated (W3C
        // baggage), through their rules, only from a trusted caller: the call's transport's own
        // setting, else the server's, else `PROPAGATION_TRUSTED_KINDS` of the core decides.
        propagation.fromInbound(inbound.metadata, {
          trusted: inbound.isBaggageTrusted ?? this._provider?.isBaggageTrusted,
        });
        // The time the caller still waits, as server-mono reads it for HTTP (server-441): a
        // `request-timeout` of its metadata, and its gRPC deadline; the earlier one holds. The
        // handler's signal and the calls it makes (HTTP, gRPC, brokers) end with it.
        callDeadline.fromInbound(inbound.metadata);
        if (inbound.deadline !== undefined) {
          callDeadline.set(Math.max(0, inbound.deadline.getTime() - Date.now()));
        }
        // The calls the handler makes end with this one (GrpcClient reads them).
        asl.set(GRPC_INBOUND, {
          signal: inbound.signal,
          ...(inbound.deadline === undefined ? {} : { deadline: inbound.deadline }),
        });
        grpcCall.setAll({
          service: method.parent.typeName,
          method: method.name,
          type: TYPES[method.methodKind],
        });
        callHandler.set('source', `${method.parent.typeName}/${method.name}`);
        caller = new CallerWatch(inbound);
        const outcome = await this._run(served, method, inbound, call, path, handled, caller);
        if (!('stream' in outcome)) {
          const code = outcome.ok ? 0 : outcome.failure.code;
          grpcCall.set('status', code);
          handled(code);
        }
        return outcome;
      },
      given === undefined ? {} : { correlationId: given },
    );
  }

  private async _run(
    mounted: Mounted | undefined,
    method: DescMethod,
    inbound: GrpcInbound,
    call: GrpcCall,
    path: string,
    handled: (code: number) => void,
    caller: CallerWatch,
  ): Promise<GrpcOutcome> {
    const served = mounted !== undefined && 'lazy' in mounted ? await this._load(mounted) : mounted;
    if (served instanceof BaseError) {
      // The client sees INTERNAL; the log names the problem. The next call loads again.
      log.error('a lazy grpc controller could not be loaded', served, { path });
      return { ok: false, failure: failureOf(served, false) };
    }
    if (served === undefined) {
      return this._failed(
        setupError('leyyo.grpc.not-mounted', `${path} is not mounted`, {
          hint: 'The server only routes the methods GrpcServerHost mounted to it, so an application cannot cause this; it is an internal check.',
          fix: 'This is a bug of leyyo; report it with the stack.',
        }),
      );
    }
    served.observed();
    if (served.closed !== undefined) {
      // The client sees INTERNAL; the log names the problem, as the warning at start did.
      log.error('a closed grpc method was called', served.closed, { path });
      return { ok: false, failure: failureOf(served.closed, false, served.plan) };
    }
    const view = served.view;
    if (served.isEach) {
      const within = asl.bind((fn: () => Promise<unknown>) => fn()) as Within;
      return {
        ok: true,
        stream: new EachStream(served, method, inbound, call, within, handled, caller),
      };
    }
    // A request of a .proto (proto first, or a contract bound to its service) is checked against
    // its protovalidate rules; a code-first one has none, its DTO is checked by its @Input. A request
    // of a stream as it comes.
    const isChecked = view === undefined || view.isBound;
    const raw =
      view === undefined
        ? inbound.messages === undefined
          ? inbound.message
          : mapStream(inbound.messages, async (m) => {
              await grpcValidation.check(method.input, m);
              return m;
            })
        : inbound.messages !== undefined
          ? mapStream(inbound.messages, async (m) => {
              if (isChecked) {
                await grpcValidation.check(method.input, m);
              }
              return view.toPlain(m);
            })
          : inbound.message === undefined
            ? {}
            : view.toPlain(inbound.message);
    // Checked before the handler; a broken rule fails the call in its context, like a check.
    let invalid: BaseError | undefined;
    if (isChecked && inbound.message !== undefined) {
      await grpcValidation.check(method.input, inbound.message).catch((e: unknown) => {
        invalid = BaseError.cast(e);
      });
    }
    const result = await served.plan.invoke(raw, (ctx) => {
      caller.follow(ctx.$leyyo);
      ctx.setLocal(GRPC_CALL, call);
      ctx.setLocal(CALL_REQUEST, requestOf(call));
      if (invalid !== undefined) {
        throw invalid;
      }
    });
    if (!result.ok) {
      return { ok: false, failure: filtered(result, localeOf(), served.plan) };
    }
    const isStreaming =
      method.methodKind === 'server_streaming' || method.methodKind === 'bidi_streaming';
    const { stream } = result;
    if (isStreaming !== (stream !== undefined)) {
      return this._failed(
        setupError(
          'leyyo.grpc.wrong-answer',
          isStreaming
            ? `${served.target} serves the streaming ${path}; return an AsyncIterable (an async function*)`
            : `${served.target} serves ${path}, which answers once; return a message, not an AsyncIterable`,
          {
            path,
            target: served.target,
            hint: 'A streaming method answers with a stream of messages (an AsyncIterable); a unary or client-streaming one answers once, with one message.',
            fix: isStreaming
              ? `Write ${served.target} as an async generator (async *method(input) { yield message; }).`
              : `Return one message (or a Promise of it) from ${served.target}, not an async generator.`,
          },
        ),
      );
    }
    const metadata = metadataOf();
    if (stream !== undefined) {
      const within = asl.bind((fn: () => Promise<unknown>) => fn()) as Within;
      return {
        ok: true,
        stream: new OutputStream(stream, method, inbound.signal, within, handled, view),
        ...(metadata === undefined ? {} : { metadata }),
      };
    }
    try {
      return {
        ok: true,
        message:
          view === undefined
            ? messageTool.restore(method.output, result.body)
            : view.fromPlain(method.output, result.body),
        ...(metadata === undefined ? {} : { metadata }),
      };
    } catch (e) {
      return this._failed(e);
    }
  }

  /**
   * The compiled method of a lazy controller, its class loaded on the first call (calls during the
   * load share it); the error of a failed load, so the call fails with it.
   */
  private async _load(mounted: LazyServed): Promise<Served | BaseError | undefined> {
    try {
      // Into the container of the mount, as the eager controllers.
      const container = mounted.lazy.compile.container;
      const loaded = await mounted.lazy.host.load(container === undefined ? {} : { container });
      return loaded.get(`/${mounted.method.parent.typeName}/${mounted.method.name}`);
    } catch (e) {
      return BaseError.cast(e);
    }
  }

  private _failed(thrown: unknown): GrpcOutcome {
    return { ok: false, failure: failureOf(thrown, true) };
  }
}

/** The gRPC server of the process. */
export const grpcServer: GrpcServer = new GrpcServerImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.grpc.server', async () => {
  await grpcServer.close();
  grpcServer.$testReset();
});

/**
 * Puts the gRPC server into the lifecycle: the controllers are mounted when the application gets
 * ready, and the server listens once every check of the start passed (`@OnServe`). It closes when
 * startup rolls back or the application drains. The health
 * service answers from `healthChecks` of `@leyyo/core` and `grpcMetrics` measures the calls
 * through `metricFactory`; both report once the application plugs in its infra package. A server
 * attached after `start` ran (inside a ready hook that runs after it, or while the application
 * runs) joins the same way as it is attached (record-39).
 */
@Injectable()
export class GrpcServerHost {
  private _needsClose = false;
  /** Whether the start still goes on (`listen` has not run): a late one listens there. */
  private _isStarting = true;

  /**
   * Mounts the controllers of the application this host runs in (those of its container, not every
   * controller of the process), so the checks of the start see them. From here to the close a
   * server joins as it is attached (record-39).
   */
  @OnReady()
  start(): void {
    this._isStarting = true;
    this._needsClose = grpcServer.mount({ container: containerOf(this) }) !== undefined;
    // The area holds one server: the watch is told only when none was attached in time.
    grpcServerAttachWatch.watch((s) => {
      this._startLate(s);
    });
  }

  /**
   * Starts listening, once every check of the start passed; a server attached during the start
   * (after `start`) listens here too, and one that cannot fails the start as one attached in time.
   */
  @OnServe()
  async listen(): Promise<void> {
    await grpcServer.listen();
    this._isStarting = false;
  }

  /** Ends the watch, then waits for the running calls and closes the server. */
  @OnDrain()
  async stop(call?: HookCall): Promise<void> {
    grpcServerAttachWatch.unwatch();
    if (!this._needsClose) {
      return;
    }
    this._needsClose = false;
    await grpcServer.close(call?.timeoutMs);
  }

  /** Releases a mounted server when startup rolls back and the drain stage is skipped. */
  @OnShutdown()
  async rollback(call: HookCall): Promise<void> {
    await this.stop(call);
  }
  /**
   * Brings a server attached after `start` into the lifecycle, in the attach itself: it is mounted
   * with the health and reflection services of its setup (the application has no controllers, or
   * `start` had refused them without a server); what the mount refuses reaches the caller of
   * `attach()`. During the start it listens in `listen`; after it, at once, a failure logged as an
   * error.
   */
  private _startLate(server: GrpcServerProvider): void {
    this._needsClose = grpcServer.mount({ container: containerOf(this) }) !== undefined;
    if (this._isStarting) {
      return;
    }
    grpcServer.listen().catch((e: unknown) => {
      log.error('A gRPC server attached after the start failed to listen', e, {
        server: server.name,
        provider: server.tech,
      });
    });
  }
}
