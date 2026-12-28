import {
  type AnyClass,
  asl,
  callDeadline,
  callSignal,
  attachGuard,
  BadRequestError,
  type BaseError,
  callEndpointTool,
  type CallEndpointInput,
  correlation,
  DeveloperError,
  httpErrorRegistry,
  Injectable,
  InternalServerError,
  logger,
  OnBootstrap,
  OnShutdown,
  propagation,
  provider,
  reviveError,
  serialize,
  setupError,
  testResets,
  transportPolicy,
  type TransportInsecure,
} from '@leyyo/core';
import { circuits, type Circuit } from '@leyyo/util-circuit';
import { remoteServices, type RemoteServiceDef, type TokenProvider } from '@leyyo/util-remote';
import { retryTool } from '@leyyo/util-retry';
import { rpcsOf } from '../contract/grpc-api.ts';
import { grpcContract, type GrpcContractView } from '../contract/grpc-contract.ts';
import { grpcTlsTool, type GrpcTls } from '../wire/tls-tool.ts';
import {
  create,
  type DescMessage,
  type DescMethod,
  type DescService,
  type Message,
  type MessageInitShape,
  type MessageShape,
} from '@bufbuild/protobuf';
import { MethodOptions_IdempotencyLevel } from '@bufbuild/protobuf/wkt';
import { GRPC_INBOUND } from '../wire/inbound.ts';
import { grpcStatus, type GrpcFailure } from '../wire/status.ts';
import type { GrpcStream } from '../wire/stream.ts';
import { GrpcClientCanceledError } from './errors/grpc-client-canceled.error.ts';
import { GrpcClientNetworkError } from './errors/grpc-client-network.error.ts';
import { GrpcClientTimeoutError } from './errors/grpc-client-timeout.error.ts';
import { GrpcClientUpstreamError } from './errors/grpc-client-upstream.error.ts';
import { GrpcAudienceItems, type GrpcAudience } from './grpc-audience.ts';
import {
  checkKeepAlive,
  checkThreshold,
  checkTimeout,
  GrpcClientProvider,
  type DurationThreshold,
  type GrpcCallRequest,
  type GrpcChannel,
} from './provider.ts';
import { FQN } from '../leyyo/namespace.ts';

const log = logger.named(FQN.of('GrpcClient'));

/** The default `keepAliveMs` of an `internal` client. */
const INTERNAL_KEEP_ALIVE_MS = 30_000;
/**
 * The default `keepAliveMs` of an `external` client: gRPC's own servers answer pings more often
 * than every 5 minutes with `ENHANCE_YOUR_CALM` and close the connection.
 */
const EXTERNAL_KEEP_ALIVE_MS = 360_000;

/** Metadata keys that carry credentials, for the report to the transport policy. */
const CREDENTIAL_KEY = /auth|token|key|secret|password|cookie/i;

/** Options of a `GrpcClient` (`.options(...)`). */
export interface GrpcClientConfig {
  /** The deadline of every call of this client; the provider's by default. */
  readonly timeoutMs?: number;
  /** Text metadata sent with every call; keys in lower case. */
  readonly metadata?: Readonly<Record<string, string>>;
  /**
   * Who the client calls. `internal`, a service of the same system: it gets the call's context
   * (the correlation id, `baggage`) and its error answers are revived as their own classes.
   * `external`, a third party: it gets none of the context, and its error answers become the class
   * of their status. `internal` by default when the client calls a code-first contract
   * (`.contract(...)`, or a service generated from one), `external` otherwise.
   */
  readonly audience?: GrpcAudience;
  /**
   * How long the connection may be silent while calls run before it is pinged, in milliseconds, so
   * a connection that died without a word is replaced instead of failing every call; the
   * provider's, else 30 s for an `internal` audience and 6 min for an `external` one (gRPC servers
   * outside Leyyo refuse pings more often than every 5 min). `0` sends none.
   */
  readonly keepAliveMs?: number;
  /**
   * Sends the correlation id of the active context; by default for an `internal` audience only.
   */
  readonly shouldSendCorrelationId?: boolean;
  /**
   * Sends the context fields marked `propagate` in the W3C `baggage` metadata. Follows
   * `shouldSendCorrelationId` by default, which follows the `audience`.
   */
  readonly shouldPropagate?: boolean;
  /**
   * Passes an `UNAUTHENTICATED` or `PERMISSION_DENIED` of the remote on to this service's caller
   * as it is (`UnauthorizedError`, `ForbiddenError`, or the remote's own class of that status).
   * Otherwise it is `GrpcClientUpstreamError` (502): the remote refused this service, not the
   * caller, and a vendor's refusal must not sign the caller out. `true` by default for an
   * `internal` audience (a service of the same system that judges the caller's own token), `false`
   * for `external`.
   */
  readonly shouldPassAuthErrors?: boolean;
  /**
   * The name of the service this client calls (`order-service`), reported as `remote` of its call
   * endpoints. Without it, the first label of the target's host when the host is a name
   * (`order-service` from `order-service.orders.svc.cluster.local:50052`); none for an IP address
   * or `localhost`.
   */
  readonly remote?: string;
  /**
   * TLS for a call that leaves the cluster: `true` checks the server against the system's CAs;
   * options give own CAs, a client certificate (mutual TLS) or the expected server name.
   * Plaintext without it: then the target must be on loopback, in the trusted network of the
   * deployment (`TRANSPORT_TRUSTED_HOSTS`), or the client needs `insecure` (common-1660).
   */
  readonly tls?: boolean | GrpcTls;
  /**
   * The exception of the client from the transport policy of `@leyyo/core` (`transportPolicy`,
   * common-1660): a client without `tls` to a target off loopback is refused at attach
   * (`leyyo.core.transport.refused`) unless it has `insecure: { reason: 'mTLS by the mesh' }` or
   * its host is in `TRANSPORT_TRUSTED_HOSTS`. The reason is required in `staging` and
   * `production` (from the application's config: a `TransportInsecureConfig` field reads
   * `<PREFIX>_INSECURE_REASON`); every exception is warned about once and listed in the health
   * output (`transport-exceptions`).
   */
  readonly insecure?: TransportInsecure;
  /** The thresholds of every call of this client; the provider's by default. */
  readonly durationThreshold?: DurationThreshold;
  /**
   * The service it calls, a class of `@RemoteService` (`@leyyo/util-remote`), shared with the HTTP
   * clients of the same service (grpc-20). The client takes from it what it does not give itself:
   * - the target (`grpcTarget`), when the setup has no `.target(...)`;
   * - `timeoutMs` and the `remote` name;
   * - its token, sent as `authorization: Bearer ...` metadata on every call that carries no
   *   `authorization` of its own; a stream asks for it when its iteration starts;
   * - `retry`: a unary call that could not reach the server (`GrpcClientNetworkError`) is tried
   *   again, each try with a deadline of its own: a method declared `NO_SIDE_EFFECTS` or
   *   `IDEMPOTENT` (`idempotency_level` of the `.proto`), or a call given `isIdempotent`, always,
   *   any other only when it was surely never processed (no connection, a refused stream). A call
   *   that timed out or was answered is not (it may have been done), and streams go once;
   * - `circuit`, one per service named after its FQN whatever client or transport calls it: it
   *   counts the unary and client-streaming calls that could not reach the server or timed out, and
   *   while it is open such a call fails with `CircuitOpenError` without being sent. Server and
   *   bidi streams are not guarded.
   */
  readonly remoteService?: AnyClass;
}

/** Options of one call. */
export interface GrpcCallOptions {
  /** Text metadata of this call; keys in lower case. */
  readonly metadata?: Readonly<Record<string, string>>;
  /**
   * The deadline of this call; the client's, else the provider's. Made in a handler of a gRPC
   * call, it is never later than that call's deadline.
   */
  readonly timeoutMs?: number;
  /**
   * Whether the call may be sent twice, for the `retry` of the client's `@RemoteService`; as the
   * method's `idempotency_level` says by default.
   */
  readonly isIdempotent?: boolean;
  /** The thresholds of this call; the client's, else the provider's. */
  readonly durationThreshold?: DurationThreshold;
  /**
   * Cancels the call; it then fails with `GrpcClientCanceledError`. A call made in a handler ends
   * with the handler's own signal too (`callSignal` of `@leyyo/core`): its `@Timeout` passed, its
   * caller went away, the time of its job is up.
   */
  readonly signal?: AbortSignal;
}

/** The method names of a service. */
type MethodName<S extends DescService> = keyof S['method'] & string;

/** The request of a method: its message, or the init shape of it. */
type InputOf<S extends DescService, K extends MethodName<S>> = MessageInitShape<
  S['method'][K]['input']
>;

/** The answer of a method. */
type OutputOf<S extends DescService, K extends MethodName<S>> = MessageShape<
  S['method'][K]['output']
>;

/** A call resolved by `#prepare`. */
interface Prepared {
  readonly method: DescMethod;
  readonly channel: GrpcChannel;
  readonly path: string;
  readonly request: GrpcCallRequest;
  /** When the call started, `performance.now()`. */
  readonly startedAt: number;
  readonly threshold: DurationThreshold | undefined;
  /** The metadata of `request`, to add the token of the service to. */
  readonly metadata: Record<string, string>;
  /** The token of the service, once the metadata carries it. */
  token?: string;
}

/** What the requests of a client-streaming or bidi call threw, so the call fails with it. */
interface Source {
  isFailed: boolean;
  error: unknown;
}

/** How a call took: its duration and how it grades against its thresholds. */
interface CallDuration {
  readonly durationMs: number;
  readonly durationKind: 'expected' | 'warn' | 'error';
}

/** `methodKind` of protobuf-es in words, for errors. */
const KINDS: Readonly<Record<DescMethod['methodKind'], string>> = {
  unary: 'unary',
  server_streaming: 'server-streaming',
  client_streaming: 'client-streaming',
  bidi_streaming: 'bidi',
};

/**
 * The methods of each client as call endpoints on the hub (`callEndpointTool`): declared once per
 * client, with the library of the provider, and marked used on every call. The target is the
 * method's template (`orders.OrderService/GetOrder`), never the address; the source is the
 * client's name, the remote the service it calls (`GrpcClient.remote`).
 */
class ClientEndpoints {
  private readonly _observers = new WeakMap<GrpcClient, Map<string, () => void>>();

  /** Declares the methods of `client` the first time; the markers by method name. */
  of(client: GrpcClient, tech: string): Map<string, () => void> {
    let observers = this._observers.get(client);
    if (observers === undefined) {
      observers = new Map();
      for (const [name, endpoint] of this._endpointsOf(client, tech)) {
        callEndpointTool.declare(endpoint);
        observers.set(name, callEndpointTool.observer(endpoint));
      }
      this._observers.set(client, observers);
    }
    return observers;
  }

  /**
   * The endpoints of those of `clients` declared so far, read by `callEndpointTool` when the hub
   * gets its transport after them (leyyo/common-mono `docs/hooks.md`, section 9): built again
   * from the clients the pool keeps anyway. A client not declared yet (no provider) is left to
   * its own declaration.
   */
  declaredOf(clients: readonly GrpcClient[]): CallEndpointInput[] {
    const tech = provider.find(GrpcClientProvider)?.tech;
    if (tech === undefined) {
      return [];
    }
    return clients
      .filter((c) => this._observers.has(c))
      .flatMap((c) => this._endpointsOf(c, tech).map(([, endpoint]) => endpoint));
  }

  /** The methods of `client` as call endpoints, by method name. */
  private _endpointsOf(client: GrpcClient, tech: string): [string, CallEndpointInput][] {
    return client.service.methods.map((method) => [
      method.name,
      {
        area: 'grpc',
        tech,
        role: 'client',
        target: `${client.service.typeName}/${method.name}`,
        source: client.name,
        ...(client.remote === undefined ? {} : { remote: client.remote }),
      },
    ]);
  }
}

const clientEndpoints = new ClientEndpoints();

const TARGET = /^[A-Za-z0-9.-]+:\d{1,5}$|^\[[0-9a-fA-F:]+\]:\d{1,5}$/;
const METADATA_KEY = /^[a-z0-9][a-z0-9._-]*$/;
/** A value of an ASCII metadata key: printable ASCII and spaces, never CR, LF or another control. */
const METADATA_VALUE = /^[\x20-\x7e]*$/;

/**
 * Checks metadata given in code: lower-case keys, no binary (`-bin`) entries.
 * @throws {DeveloperError} `leyyo.grpc.client.invalid-metadata`.
 */
function checkMetadata(metadata: Readonly<Record<string, string>> | undefined): void {
  for (const key of Object.keys(metadata ?? {})) {
    if (!METADATA_KEY.test(key) || key.endsWith('-bin') || key.startsWith('grpc-')) {
      throw new DeveloperError(
        'leyyo.grpc.client.invalid-metadata',
        `Metadata keys are lower case, never -bin or grpc- ones: '${key}'`,
        {
          key,
          hint: 'gRPC metadata keys are lower-case ASCII; -bin keys carry binary values and grpc- keys belong to the protocol, so neither is set by hand.',
          fix: "Write the key in lower case with letters, digits, '.', '_' or '-', e.g. metadata: { 'tenant-id': tenantId }; the correlation id and the baggage are added by the client, never in metadata.",
        },
      );
    }
  }
}

/**
 * Refuses a metadata value gRPC cannot carry: an ASCII key (one not ending in `-bin`) takes
 * printable ASCII and spaces only, never CR, LF, another control character or anything past
 * ASCII. Checked on the metadata as sent (the client's, the call's and the context's), before the
 * call goes out. grpc-js threw a native error with the value in its message; Connect failed the
 * call as `UNAVAILABLE`, an unreachable server. The value itself stays out of the error: it may
 * come from a caller.
 * @throws {BadRequestError} a metadata value that cannot be sent.
 * @see https://github.com/grpc/grpc/blob/master/doc/PROTOCOL-HTTP2.md (ASCII-Value)
 */
function checkMetadataValues(
  metadata: Readonly<Record<string, string>>,
  path: string,
  target: string,
): void {
  for (const [key, value] of Object.entries(metadata)) {
    if (!key.endsWith('-bin') && !METADATA_VALUE.test(value)) {
      throw new BadRequestError(`The value of the metadata ${key} cannot be sent`, {
        path,
        key,
        $internal: { target },
      });
    }
  }
}

/**
 * Calls one target service: `GrpcClient.create('orders').service(OrderService)
 * .target('orders-service:50052').attach()`, then `client.call('getOrder', { orderId })`. Sends
 * through the provider of the `grpc-client` area, adds the deadline (and, for an `internal`
 * audience, the correlation id and the baggage), and turns a failed call into the error the
 * service answered (by its name, for an `internal` audience only), or into the HTTP error class of
 * its status.
 */
export class GrpcClient<S extends DescService = DescService> {
  readonly name: string;
  readonly service: S;
  /** `host:port`. */
  readonly target: string;
  /**
   * The service it calls (`order-service`): the `remote` option, or the first label of the
   * target's host when the host is a name; `undefined` for an IP address or `localhost`.
   */
  readonly remote: string | undefined;
  /** Who the client calls: the config's `audience`, else as the client's service implies. */
  readonly audience: GrpcAudience;
  /** Whether an `UNAUTHENTICATED` or `PERMISSION_DENIED` is passed on (`shouldPassAuthErrors`). */
  readonly shouldPassAuthErrors: boolean;
  private readonly _config: GrpcClientConfig;
  private _channel: GrpcChannel | undefined;
  /** The code-first contract of the service: requests and answers are DTO data. */
  private readonly _view: GrpcContractView | undefined;
  /** The `@RemoteService` of the config, when it names one. */
  private readonly _remoteService: RemoteServiceDef | undefined;

  /** The setup of a client: `.service(...)`, `.target(...)`, `.options(...)`, `.attach()`. */
  static create(name?: string): GrpcTargetSetup {
    return new GrpcTargetSetup(name, (n, s, t, c) => new GrpcClient(n, s, t, c));
  }

  protected constructor(name: string, service: S, target: string, config: GrpcClientConfig) {
    this.name = name;
    this.service = service;
    this.target = target;
    this._config = config;
    this._remoteService =
      config.remoteService === undefined ? undefined : remoteServices.get(config.remoteService);
    this.remote = config.remote ?? this._remoteService?.remote ?? this._remoteOf(target);
    this._view = grpcContract.findView(service);
    // A code-first contract is served by a service of the same system.
    // A contract bound to another .proto (`@GrpcApi(name, { service })`) may stand for a third party's
    // service, so only a code-first contract makes the client internal by itself.
    this.audience =
      config.audience ?? (this._view === undefined || this._view.isBound ? 'external' : 'internal');
    this.shouldPassAuthErrors = config.shouldPassAuthErrors ?? this.audience === 'internal';
    // Every client that leaves the machine goes over TLS, whatever the environment
    // (common-1660): the core decides; a plaintext target on loopback needs nothing.
    transportPolicy.check({
      kind: 'grpc',
      name,
      address: target,
      tls: config.tls === undefined || config.tls === false ? 'none' : 'verified',
      hasCredentials:
        this._remoteService?.token !== undefined ||
        Object.keys(config.metadata ?? {}).some((k) => CREDENTIAL_KEY.test(k)),
      insecure: config.insecure,
      setting: 'the tls option of the GrpcClient, or its insecure option',
    });
  }

  /**
   * The client seen as the code-first contract it calls: `orders.asContract(OrderApi).getOrder(dto)`
   * sends the DTO and gives back the answer's DTO data, a stream as an `AsyncIterable`.
   * @throws {DeveloperError} `leyyo.grpc.client.other-contract` when the client calls another
   * service.
   */
  asContract<C extends object>(contract: abstract new (...args: never[]) => C): C {
    const view = grpcContract.viewOf(contract);
    if (view !== this._view) {
      throw new DeveloperError(
        'leyyo.grpc.client.other-contract',
        `The client ${this.name} calls ${this.service.typeName}, not the contract ${contract.name}`,
        {
          client: this.name,
          service: this.service.typeName,
          contract: contract.name,
          hint: 'asContract gives the methods of the contract the client was set up with (.contract(...)); another contract is another service.',
          fix: `Set the client up with the contract: GrpcClient.create('${this.name}').contract(${contract.name}).target(...).attach().`,
        },
      );
    }
    const methods: Record<string, (input: never) => unknown> = {};
    for (const rpc of rpcsOf(contract)) {
      const name = rpc.member as MethodName<S>;
      methods[rpc.member] = (input: never): unknown => {
        switch (rpc.stream) {
          case 'none':
            return this.call(name, input);
          case 'server':
            return this.callServerStream(name, input);
          case 'client':
            return this.callClientStream(name, input);
          case 'bidi':
            return this.callBidiStream(name, input);
        }
      };
    }
    return methods as unknown as C;
  }

  /** The request message: made of the DTO data of a contract, or of its init shape. */
  private _requestOf(method: DescMethod, input: unknown): Message {
    return this._view === undefined
      ? create(method.input, input as MessageInitShape<DescMessage>)
      : this._view.fromPlain(method.input, serialize(input));
  }

  /** The answer: the DTO data of a contract, or the message itself. */
  private _answerOf(message: Message): never {
    return (this._view === undefined ? message : this._view.toPlain(message)) as never;
  }

  /**
   * Calls a unary method and gives back its answer.
   * @throws {BaseError} the error the service answered, by its name, or the HTTP error class of
   * the status (`NotFoundError`, `NotImplementedError`, ...).
   * @throws {GrpcClientTimeoutError} the deadline passed.
   * @throws {GrpcClientNetworkError} the server could not be reached.
   * @throws {GrpcClientCanceledError} the signal canceled the call.
   * @throws {GrpcClientUpstreamError} the remote answered `UNAUTHENTICATED` or `PERMISSION_DENIED`
   * and the client does not pass them on (`shouldPassAuthErrors`).
   * @throws {BadRequestError} a metadata value that cannot be sent; nothing is sent.
   * @throws {DeveloperError} `leyyo.grpc.client.unknown-method`,
   * `leyyo.grpc.client.missing-timeout`, `leyyo.grpc.client.invalid-metadata`,
   * `leyyo.core.provider.missing` without a provider.
   */
  async call<K extends MethodName<S>>(
    name: K,
    input: InputOf<S, K>,
    options: GrpcCallOptions = {},
  ): Promise<OutputOf<S, K>> {
    // Checked once, before the circuit and the tries: a wrong name or option is no failed call.
    let prepared: Prepared | undefined = this._prepare(name, 'unary', options);
    const isIdempotent =
      options.isIdempotent ??
      prepared.method.idempotency !== MethodOptions_IdempotencyLevel.IDEMPOTENCY_UNKNOWN;
    let isUnsent = false;
    const attempt = async (): Promise<OutputOf<S, K>> => {
      const call = prepared ?? this._prepare(name, 'unary', options);
      prepared = undefined;
      await this._authorize(call);
      const reply = await call.channel.unary(
        call.method,
        this._requestOf(call.method, input),
        call.request,
      );
      const duration = this._durationOf(call, !reply.ok);
      if (reply.ok) {
        return this._answerOf(reply.message);
      }
      isUnsent = reply.failure.isUnsent === true;
      throw this._errorOf(reply.failure, call, duration);
    };
    const circuit = this._circuitOf();
    const once = circuit === undefined ? attempt : () => circuit.run(attempt);
    const retry = this._remoteService?.retry;
    if (retry === undefined) {
      return once();
    }
    return retryTool.run(once, {
      ...retry,
      // An answered or timed-out call may have been done, and so may one whose connection was
      // lost: that one goes again only when doing it twice does no harm.
      isRetryable: (e) => e instanceof GrpcClientNetworkError && (isIdempotent || isUnsent),
      signal: options.signal,
    });
  }

  /**
   * The circuit of the service, when its `@RemoteService` has one: named after the FQN, so the
   * HTTP clients of the service share it. A failure is a call that could not reach the server or
   * timed out, never an answer of the service.
   */
  private _circuitOf(): Circuit | undefined {
    const service = this._remoteService;
    if (service?.circuit === undefined) {
      return undefined;
    }
    const { isFailure, ...rest } = service.circuit;
    return circuits.of(service.fqn, {
      ...rest,
      isFailure: (e) =>
        (e instanceof GrpcClientNetworkError || e instanceof GrpcClientTimeoutError) &&
        (isFailure?.(e) ?? true),
    });
  }

  /**
   * Adds the token of the service (`@RemoteService({ token })`) as `authorization` metadata,
   * unless the call or the client gave one.
   * @throws {unknown} what the token provider threw, as it is.
   * @throws {BadRequestError} a token the metadata cannot carry.
   */
  private async _authorize(call: Prepared): Promise<void> {
    const provide = this._remoteService?.token;
    if (provide === undefined || call.metadata['authorization'] !== undefined) {
      return;
    }
    const token = await (isRefusable(provide)
      ? provide({ timeoutMs: call.request.timeoutMs })
      : provide());
    if (token !== undefined && token !== '') {
      const authorization = `Bearer ${token}`;
      checkMetadataValues({ authorization }, call.path, this.target);
      call.metadata['authorization'] = authorization;
      call.token = token;
    }
  }

  /** Tells the token provider of a token the server refused (`UNAUTHENTICATED`). */
  private _noteRefusal(failure: GrpcFailure, call: Prepared): void {
    const provide = this._remoteService?.token;
    if (failure.code === 16 && call.token !== undefined && provide && isRefusable(provide)) {
      provide.refuse(call.token);
    }
  }

  /**
   * A stream that asks for the token of the service when its iteration starts, then opens.
   * @yields {T} the messages of the opened stream.
   */
  private async *_authorized<T>(call: Prepared, open: () => AsyncIterable<T>): AsyncIterable<T> {
    await this._authorize(call);
    yield* open();
  }

  /**
   * Calls a server-streaming method and gives its messages as they come: `for await (const order
   * of client.callServerStream('watch', input))`. Leaving the loop early cancels the call; the
   * deadline covers the whole stream.
   * @throws {BaseError} while iterating: the errors of `call`, after the messages that came.
   * @throws {DeveloperError} the errors of `call`, when called.
   */
  callServerStream<K extends MethodName<S>>(
    name: K,
    input: InputOf<S, K>,
    options: GrpcCallOptions = {},
  ): AsyncIterable<OutputOf<S, K>> {
    const call = this._prepare(name, 'server_streaming', options);
    const open = (): AsyncIterable<OutputOf<S, K>> =>
      this._read(
        call.channel.serverStream(call.method, this._requestOf(call.method, input), call.request),
        call,
      );
    return this._remoteService?.token === undefined ? open() : this._authorized(call, open);
  }

  /**
   * Calls a client-streaming method: sends the requests as `inputs` gives them (messages or their
   * init shapes), then gives back the answer.
   * @throws {BaseError} the errors of `call`.
   * @throws {unknown} what `inputs` threw, as it is: the call is cancelled then.
   * @throws {DeveloperError} the errors of `call`.
   */
  async callClientStream<K extends MethodName<S>>(
    name: K,
    inputs: AsyncIterable<InputOf<S, K>>,
    options: GrpcCallOptions = {},
  ): Promise<OutputOf<S, K>> {
    const call = this._prepare(name, 'client_streaming', options);
    const send = async (): Promise<OutputOf<S, K>> => {
      await this._authorize(call);
      const source: Source = { isFailed: false, error: undefined };
      const reply = await call.channel.clientStream(
        call.method,
        this._write(call.method, inputs, source),
        call.request,
      );
      const duration = this._durationOf(call, !reply.ok || source.isFailed);
      if (source.isFailed) {
        throw source.error;
      }
      if (reply.ok) {
        return this._answerOf(reply.message);
      }
      throw this._errorOf(reply.failure, call, duration);
    };
    const circuit = this._circuitOf();
    return circuit === undefined ? send() : circuit.run(send);
  }

  /**
   * Calls a bidi method: sends the requests as `inputs` gives them and gives the answers as they
   * come, at the same time.
   * @throws {BaseError} while iterating: the errors of `call`, after the messages that came.
   * @throws {unknown} while iterating: what `inputs` threw, as it is; the call is cancelled then.
   * @throws {DeveloperError} the errors of `call`, when called.
   */
  callBidiStream<K extends MethodName<S>>(
    name: K,
    inputs: AsyncIterable<InputOf<S, K>>,
    options: GrpcCallOptions = {},
  ): AsyncIterable<OutputOf<S, K>> {
    const call = this._prepare(name, 'bidi_streaming', options);
    const open = (): AsyncIterable<OutputOf<S, K>> => {
      const source: Source = { isFailed: false, error: undefined };
      const stream = call.channel.bidiStream(
        call.method,
        this._write(call.method, inputs, source),
        call.request,
      );
      return this._read(stream, call, source);
    };
    return this._remoteService?.token === undefined ? open() : this._authorized(call, open);
  }

  /**
   * The first DNS label of the target's host (`order-service` from
   * `order-service.orders.svc.cluster.local:50052`); `undefined` for an IP address or `localhost`.
   */
  private _remoteOf(target: string): string | undefined {
    if (target.startsWith('[')) {
      return undefined;
    }
    const host = target.slice(0, target.lastIndexOf(':'));
    if (/^\d+(\.\d+){3}$/.test(host)) {
      return undefined;
    }
    const label = host.split('.')[0]?.toLowerCase();
    return label === undefined || label === '' || label === 'localhost' ? undefined : label;
  }

  /** Closes the channel; the next call opens a new one. */
  close(): void {
    this._channel?.close();
    this._channel = undefined;
  }

  /**
   * The method of the kind, the channel and the resolved request of a call.
   * @throws {DeveloperError} `leyyo.grpc.client.unknown-method`,
   * `leyyo.grpc.client.missing-timeout`, `leyyo.grpc.client.invalid-metadata`.
   */
  private _prepare(
    name: string,
    kind: DescMethod['methodKind'],
    options: GrpcCallOptions,
  ): Prepared {
    const method = this.service.method[name];
    if (method?.methodKind !== kind) {
      throw new DeveloperError(
        'leyyo.grpc.client.unknown-method',
        `${this.service.typeName} has no ${KINDS[kind]} method '${name}'`,
        {
          service: this.service.typeName,
          method: name,
          kind: KINDS[kind],
          hint: `Each call method sends one kind of gRPC method (call: unary, callServerStream: server-streaming, ...), by its name in the generated ${this.service.typeName}.`,
          fix: `Use the name of the method as the generated service has it (lowerCamelCase, e.g. 'getOrder') with the call method of its kind: call(...) for unary, callServerStream(...) for server-streaming, and so on; regenerate the code when the .proto changed.`,
        },
      );
    }
    checkTimeout(options.timeoutMs);
    checkThreshold(options.durationThreshold);
    checkMetadata(options.metadata);
    const sender = provider.get(GrpcClientProvider);
    const timeoutMs =
      options.timeoutMs ??
      this._config.timeoutMs ??
      this._remoteService?.timeoutMs ??
      sender.timeoutMs;
    if (timeoutMs === undefined) {
      throw new DeveloperError(
        'leyyo.grpc.client.missing-timeout',
        'Give a timeoutMs to the call, the client or the provider',
        {
          client: this.name,
          hint: 'Every gRPC call carries a deadline, so a call never hangs; it is taken from the call, then the client, then the provider of the grpc-client area.',
          fix: `Give it at one of the levels:\nclient.call('getOrder', input, { timeoutMs: 5_000 })\nGrpcClient.create('${this.name}').service(OrderService).target('orders-service:50052').options({ timeoutMs: 5_000 })\nGrpcJsClientProvider.create().client({ timeoutMs: 5_000 }) (the default of every client)`,
        },
      );
    }
    // Inside a handler of a gRPC call: never past its deadline, and cancelled with it; inside
    // any call with a deadline (`Request-Timeout` of an HTTP call, server-441): never past it.
    const inbound = asl.find(GRPC_INBOUND);
    const lefts = [
      inbound?.deadline === undefined ? undefined : inbound.deadline.getTime() - Date.now(),
      callDeadline.remainingMs,
    ].filter((ms): ms is number => ms !== undefined);
    const remainingMs = lefts.length === 0 ? undefined : Math.max(1, Math.ceil(Math.min(...lefts)));
    const effectiveMs = remainingMs === undefined ? timeoutMs : Math.min(timeoutMs, remainingMs);
    // The signal of the handler it is made in (`@Timeout`, the caller gone, the job's time up); it
    // does not end when a server or a worker stops, so a deploy cuts no call in flight.
    const signals = [options.signal, callSignal.signal ?? inbound?.signal].filter(
      (s): s is AbortSignal => s !== undefined,
    );
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const metadata: Record<string, string> = { ...this._config.metadata, ...options.metadata };
    const isInternal = this.audience === 'internal';
    if (this._config.shouldSendCorrelationId ?? isInternal) {
      const headers: Record<string, string> = {};
      correlation.toHeaders(headers);
      for (const [key, value] of Object.entries(headers)) {
        metadata[key.toLowerCase()] = value;
      }
    }
    if (this._config.shouldPropagate ?? this._config.shouldSendCorrelationId ?? isInternal) {
      propagation.toHeaders(metadata);
    }
    const path = `/${this.service.typeName}/${method.name}`;
    // A value the metadata cannot carry is the caller's mistake, refused before anything is sent.
    checkMetadataValues(metadata, path, this.target);
    clientEndpoints.of(this, sender.tech).get(method.name)?.();
    const tls = this._config.tls;
    this._channel ??= sender.open(this.target, tls === false ? undefined : tls, {
      keepAliveMs:
        this._config.keepAliveMs ??
        sender.keepAliveMs ??
        (isInternal ? INTERNAL_KEEP_ALIVE_MS : EXTERNAL_KEEP_ALIVE_MS),
    });
    return {
      method,
      channel: this._channel,
      path,
      request: {
        metadata,
        timeoutMs: effectiveMs,
        // Fixed now: a stream opens when its iteration starts, which may be much later.
        deadline: Date.now() + effectiveMs,
        ...(signal === undefined ? {} : { signal }),
      },
      startedAt: performance.now(),
      threshold:
        options.durationThreshold ?? this._config.durationThreshold ?? sender.durationThreshold,
      metadata,
    };
  }

  /** How long the call took; a slow call that did not fail is logged by its kind. */
  private _durationOf(call: Prepared, isFailed: boolean): CallDuration {
    const durationMs = Math.round(performance.now() - call.startedAt);
    const { threshold } = call;
    const durationKind =
      threshold?.errorMs !== undefined && durationMs >= threshold.errorMs
        ? 'error'
        : threshold?.warnMs !== undefined && durationMs >= threshold.warnMs
          ? 'warn'
          : 'expected';
    if (!isFailed && durationKind !== 'expected') {
      log[durationKind]('a grpc call was slow', {
        client: this.name,
        path: call.path,
        durationMs,
        durationKind,
      });
    }
    return { durationMs, durationKind };
  }

  /**
   * The requests as messages of the method's input. What the inputs (or a request made of them)
   * throw is kept in `source`, so the call fails with it as it is, whatever the provider makes of
   * the broken stream.
   * @yields {Message} each request, as it comes.
   */
  private async *_write(
    method: DescMethod,
    inputs: AsyncIterable<unknown>,
    source: Source,
  ): AsyncIterable<Message> {
    try {
      for await (const input of inputs) {
        yield this._requestOf(method, input);
      }
    } catch (e) {
      source.isFailed = true;
      source.error = e;
      throw e;
    }
  }

  /**
   * The messages of a stream, then the error it ended with.
   * @yields {T} each answer, as it comes.
   */
  private async *_read<T>(stream: GrpcStream, call: Prepared, source?: Source): AsyncIterable<T> {
    for await (const message of stream) {
      yield this._answerOf(message);
    }
    // A stream's duration is the whole stream, measured when it ends.
    const duration = this._durationOf(
      call,
      stream.failure !== undefined || source?.isFailed === true,
    );
    if (source?.isFailed === true) {
      throw source.error;
    }
    if (stream.failure !== undefined) {
      throw this._errorOf(stream.failure, call, duration);
    }
  }

  /**
   * The error of a failed call. An `UNAUTHENTICATED` or `PERMISSION_DENIED` the client does not
   * pass on is `GrpcClientUpstreamError` (502). For an `internal` client, the error the service
   * answered when its class is known here and fits the gRPC status, with the duration; else the
   * client's error of the status (a cancel, the deadline, an unreachable server) or the HTTP error
   * class of the status. An `external` client revives nothing: the remote's message and the error
   * it named go to `sensitive`, so a third party never chooses the class or the message this
   * service's caller sees. An error the server named is never taken for an unreachable server: the
   * server answered.
   *
   * An error fits when its own status maps to the gRPC status of the call (a
   * `ServiceUnavailableError` of `UNAVAILABLE`, a `ValidationError` 422 of `INVALID_ARGUMENT`),
   * or when it is of the HTTP error class of that status. Several HTTP statuses share one gRPC
   * status (400 and 422 are both `INVALID_ARGUMENT`), so the class of the status alone would turn
   * a known class into another one.
   */
  private _errorOf(failure: GrpcFailure, call: Prepared, duration: CallDuration): BaseError {
    this._noteRefusal(failure, call);
    const known = grpcStatus.errorOf(failure);
    const status = grpcStatus.statusOf(failure.code);
    // The address of the server and the call's duration under `$internal` of `@leyyo/core`: this
    // service's log shows them, an error passed on to its caller never carries them (http-323).
    const internal = { target: this.target, ...duration };
    const params = { path: call.path, $internal: internal };
    const isInternal = this.audience === 'internal';
    if (isAuthCode(failure.code) && !this.shouldPassAuthErrors) {
      return new GrpcClientUpstreamError({
        ...params,
        status,
        $sensitive: { message: failure.message, ...(known === undefined ? {} : { error: known }) },
      });
    }
    const StatusClass = httpErrorRegistry.find(status);
    if (known !== undefined && isInternal) {
      // The `$` params of an error never travel: a class unknown here takes the call's status.
      const revived = reviveError(known, status);
      const own = revived.params['$status'];
      const isFit =
        (StatusClass !== undefined && revived instanceof StatusClass) ||
        (typeof own === 'number' && grpcStatus.codeOf(own) === failure.code);
      if (isFit) {
        revived.params = { ...revived.params, $internal: internal };
        return revived;
      }
    }
    const { timeoutMs } = call.request;
    if (failure.code === 1) {
      return new GrpcClientCanceledError(params);
    }
    if (failure.code === 4) {
      return new GrpcClientTimeoutError({ ...params, timeoutMs });
    }
    if (failure.code === 14 && known === undefined) {
      return new GrpcClientNetworkError({ ...params, reason: failure.message });
    }
    const ErrorClass = StatusClass ?? InternalServerError;
    if (!isInternal) {
      return new ErrorClass({
        ...params,
        $sensitive: { message: failure.message, ...(known === undefined ? {} : { error: known }) },
      });
    }
    return new ErrorClass(failure.message, params);
  }
}

/**
 * A token provider that takes the time limit of the call and hears of a refused token
 * (`RefusableTokenProvider` of `@leyyo/http`, which this package does not depend on).
 */
interface RefusableTokenProvider {
  (call: { readonly timeoutMs?: number | undefined }): ReturnType<TokenProvider>;
  refuse(token: string): void;
}

/** Whether a token provider can be told more; one of an older `@leyyo/http` cannot. */
function isRefusable(provide: TokenProvider): provide is RefusableTokenProvider & TokenProvider {
  return 'refuse' in provide && typeof provide.refuse === 'function';
}

/** Whether a gRPC status is a refusal of authentication or authorization. */
function isAuthCode(code: number): boolean {
  // UNAUTHENTICATED, PERMISSION_DENIED.
  return code === 16 || code === 7;
}

/** The clients of the process, by name. */
export interface GrpcClientPool {
  /**
   * The client of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.grpc.client.not-found` when there is none.
   */
  get(name?: string): GrpcClient;
  /** The client of the name, or `undefined`. */
  find(name?: string): GrpcClient | undefined;
  /** Every client, in the order they were attached. */
  list(): GrpcClient[];
  /** Only for tests: closes and forgets every client and setup. */
  $testReset(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
class GrpcClientPoolImpl implements GrpcClientPool {
  private readonly _clients = new Map<string, GrpcClient>();
  private readonly _pending = new Set<object>();

  get(name = 'main'): GrpcClient {
    const found = this._clients.get(name);
    if (found === undefined) {
      throw new DeveloperError('leyyo.grpc.client.not-found', 'No gRPC client of this name', {
        name,
        hint: 'grpcClients holds the clients the application set up with GrpcClient.create(...); a package that is given a client by name looks it up there.',
        fix: `Set up a client with that name at the start of the application:\nGrpcClient.create(${name === 'main' ? '' : `'${name}'`}).service(OrderService).target('orders-service:50052');\nor pass the name of a client that is set up.`,
      });
    }
    return found;
  }

  find(name = 'main'): GrpcClient | undefined {
    return this._clients.get(name);
  }

  list(): GrpcClient[] {
    return [...this._clients.values()];
  }

  $testReset(): void {
    for (const client of this._clients.values()) {
      client.close();
    }
    this._clients.clear();
    this._pending.clear();
  }

  /** Remembers a setup until it is attached. */
  track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached client.
   * @throws {DeveloperError} `leyyo.grpc.client.duplicate-name`.
   */
  add(setup: object, client: GrpcClient): void {
    this._pending.delete(setup);
    if (this._clients.has(client.name)) {
      throw new DeveloperError(
        'leyyo.grpc.client.duplicate-name',
        'A gRPC client of this name is already attached',
        {
          name: client.name,
          hint: 'grpcClients keeps one client per name, so a package given the name always finds the same client.',
          fix: "Give each client its own name: GrpcClient.create('orders-admin').service(...).target(...); set up a client once and reuse it through grpcClients.get(name).",
        },
      );
    }
    this._clients.set(client.name, client);
    // Declared now when the provider is there, otherwise at the start (`verify`).
    const sender = provider.find(GrpcClientProvider);
    if (sender !== undefined) {
      clientEndpoints.of(client, sender.tech);
    }
  }

  /**
   * Attaches every setup left without `.attach()`, declares the methods of every client as call
   * endpoints, then stops the start when clients have no provider.
   * @throws {DeveloperError} the errors of `attach()`, `leyyo.grpc.client.no-provider`.
   */
  verify(): void {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
    const sender = provider.find(GrpcClientProvider);
    if (sender !== undefined) {
      for (const client of this._clients.values()) {
        clientEndpoints.of(client, sender.tech);
      }
    }
    if (this._clients.size > 0 && sender === undefined) {
      throw setupError(
        'leyyo.grpc.client.no-provider',
        'There are gRPC clients but no gRPC client provider; attach one, e.g. GrpcJsClientProvider.create().attach()',
        {
          clients: [...this._clients.keys()],
          hint: 'Clients send their calls through the provider of the grpc-client area (grpc-js or Connect); without one no call can go out.',
          fix: 'Install a provider package and set it up once at the start of the application:\nGrpcJsClientProvider.create().client({ timeoutMs: 5_000 }).attach(); (@leyyo/grpc-grpcjs)\nConnectClientProvider.create().client({ timeoutMs: 5_000 }).attach(); (@leyyo/grpc-connect)',
        },
      );
    }
  }
}

const pool = new GrpcClientPoolImpl();

// A hub attached after the clients were declared reads them again; without one nothing is read.
callEndpointTool.registerSource('grpc', 'client', () => clientEndpoints.declaredOf(pool.list()));

/** The gRPC clients of the process: `grpcClients.get('orders')`. */
export const grpcClients: GrpcClientPool = pool;

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.grpc.clients', () => {
  grpcClients.$testReset();
});

/** Creates the client from what its setup collected; `GrpcClient.create` passes a closure. */
type ClientFactory = <S extends DescService>(
  name: string,
  service: S,
  target: string,
  config: GrpcClientConfig,
) => GrpcClient<S>;

/**
 * The setup of a gRPC client: `.service(...)`, `.target(...)`, `.options(...)`, `.attach()`. Each
 * method is called at most once; a setup is attached once, and one left without `.attach()` is
 * attached at the start.
 */
export class GrpcTargetSetup<S extends DescService = DescService> {
  private readonly _name: string | undefined;
  private readonly _create: ClientFactory;
  private _service: DescService | undefined;
  private _target: string | undefined;
  private _config: GrpcClientConfig | undefined;
  private _isUsed = false;

  /** Takes the name given to `GrpcClient.create` and how the client is made. */
  constructor(name: string | undefined, create: ClientFactory) {
    this._name = name;
    this._create = create;
    attachGuard.check({
      kind: 'grpc-client',
      name: name ?? 'main',
      owner: '@leyyo/grpc',
    });
    pool.track(this);
  }

  /**
   * The code-first contract it calls (a class with `@GrpcApi`): its service, and calls that send
   * and give DTO data; `client.asContract(OrderApi)` gives its methods.
   */
  contract(contract: AnyClass): GrpcTargetSetup {
    return this.service(grpcContract.viewOf(contract).service);
  }

  /** The service generated from the `.proto` (protobuf-es), e.g. `OrderService`. */
  service<T extends DescService>(service: T): GrpcTargetSetup<T> {
    this._once('service', this._service);
    this._service = service;
    return this as unknown as GrpcTargetSetup<T>;
  }

  /** `host:port` of the target service, e.g. `orders-service:50052`. */
  target(target: string): this {
    this._once('target', this._target);
    this._target = target;
    return this;
  }

  /**
   * The deadline, metadata, audience and correlation of every call.
   * @throws {DeveloperError} `leyyo.grpc.client.invalid-options`,
   * `leyyo.grpc.client.invalid-metadata`, `leyyo.grpc.client.repeated-option`.
   */
  options(config: GrpcClientConfig): this {
    this._once('options', this._config);
    if (config.audience !== undefined && !GrpcAudienceItems.includes(config.audience)) {
      throw new DeveloperError(
        'leyyo.grpc.client.invalid-options',
        `audience must be internal or external: ${config.audience}`,
        {
          option: 'audience',
          value: config.audience,
          hint: 'The audience says whether the target is a service of the same system (it gets the context, its errors are revived) or a third party (it gets neither).',
          fix: "Give audience: 'internal' or audience: 'external', or leave it out: internal for a code-first contract, external otherwise (also for a contract bound to another .proto).",
        },
      );
    }
    checkTimeout(config.timeoutMs);
    checkThreshold(config.durationThreshold);
    checkKeepAlive(config.keepAliveMs);
    checkMetadata(config.metadata);
    if (typeof config.tls === 'object') {
      grpcTlsTool.check(config.tls, 'client');
    }
    this._config = config;
    return this;
  }

  /**
   * Creates the client and adds it to the pool; it connects at its first call.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.grpc.client.attached`,
   * `leyyo.grpc.client.missing-options`, `leyyo.grpc.client.invalid-target`,
   * `leyyo.grpc.client.duplicate-name`; `leyyo.core.transport.refused` for a target off loopback
   * without `tls` and without `insecure`, `leyyo.core.transport.no-reason` for one without a reason
   * in `staging` or `production`.
   */
  attach(): GrpcClient<S> {
    this._assertOpen();
    attachGuard.check({
      kind: 'grpc-client',
      name: this._name ?? 'main',
      owner: '@leyyo/grpc',
    });
    const remoteService = this._config?.remoteService;
    this._target ??=
      remoteService === undefined ? undefined : remoteServices.grpcTargetOf(remoteService);
    if (this._service === undefined || this._target === undefined) {
      throw new DeveloperError(
        'leyyo.grpc.client.missing-options',
        'A gRPC client needs .service(...) and .target(...)',
        {
          name: this._name ?? 'main',
          hint: 'A client calls the methods of one generated service on one target, so both are needed to create it; the target may come from the grpcTarget of its @RemoteService (options({ remoteService })).',
          fix: `Give both on the setup: GrpcClient.create(${this._name === undefined ? '' : `'${this._name}'`}).service(OrderService).target('orders-service:50052'), the target from the config of the environment.`,
        },
      );
    }
    if (!TARGET.test(this._target)) {
      throw new DeveloperError(
        'leyyo.grpc.client.invalid-target',
        `The target is host:port, e.g. 'orders-service:50052': '${this._target}'`,
        {
          target: this._target,
          hint: 'The channel is opened to host:port (an IPv6 host in brackets); a scheme, a path or a missing port cannot be dialed.',
          fix: "Give the target without a scheme or a path: .target('orders-service:50052') or .target('[::1]:50052'), e.g. from the config of the environment.",
        },
      );
    }
    this._isUsed = true;
    const client = this._create(
      this._name ?? 'main',
      this._service as S,
      this._target,
      this._config ?? {},
    );
    pool.add(this, client);
    return client;
  }

  private _once(method: string, value: unknown): void {
    this._assertOpen();
    if (value !== undefined) {
      throw new DeveloperError(
        'leyyo.grpc.client.repeated-option',
        `.${method}() can be called once on a gRPC client setup`,
        {
          method,
          hint: 'Each setup method sets one part of the client; a second call would silently replace the first.',
          fix: `Call .${method}(...) once with all its values; for a second client start a new setup: GrpcClient.create('other-name').`,
        },
      );
    }
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.grpc.client.attached',
        'This gRPC client setup is already attached; create a new one',
        {
          hint: 'A setup creates one client at attach(); after it, its methods and attach() no longer reach anything.',
          fix: "Set .service(...), .target(...) and .options(...) before attach(), and start a new setup for another client: GrpcClient.create('other-name').",
        },
      );
    }
  }
}

/**
 * Puts the gRPC clients into the lifecycle: they are checked at bootstrap and closed at
 * shutdown. Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class GrpcClientHost {
  /**
   * Checks the setups and the provider.
   * @throws {DeveloperError} `leyyo.grpc.client.no-provider`.
   */
  @OnBootstrap()
  verify(): void {
    pool.verify();
  }

  /** Closes the channel of every client. */
  @OnShutdown()
  close(): void {
    for (const client of pool.list()) {
      client.close();
    }
  }
}
