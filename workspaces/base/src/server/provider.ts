import { config, DeveloperError, provider, Provider, ProviderSetup } from '@leyyo/core';
import { GrpcServerConfig } from '../config/grpc-server.config.ts';
import { grpcTlsTool, type GrpcTls } from '../wire/tls-tool.ts';
import { grpcServerAttachWatch } from './attach-watch.ts';
import type { DescMethod, DescService, Message } from '@bufbuild/protobuf';
import type { GrpcFailure } from '../wire/status.ts';
import type { GrpcStream } from '../wire/stream.ts';

/** A call as the server sees it, whatever the library. */
export interface GrpcInbound {
  /** The request of a unary or server-streaming method, decoded with its input schema. */
  readonly message?: Message;
  /** The requests of a client-streaming or bidi method, as they come; ends when the client ends. */
  readonly messages?: AsyncIterable<Message>;
  /** Text metadata, keys in lower case; binary (`-bin`) entries are left out. */
  readonly metadata: Readonly<Record<string, string>>;
  /** The client's address, when the library knows it. */
  readonly peer?: string;
  /** When the client stops waiting, if it gave a deadline. */
  readonly deadline?: Date;
  /** Aborted when the client cancels or the deadline passes. */
  readonly signal: AbortSignal;
  /**
   * Whether `signal` aborted because the server cut the call itself, past the drain time of its
   * stop: the outgoing calls of the handler are not ended then, as they are for a caller that left.
   * Left out, every abort is the caller's.
   */
  readonly isServerCut?: () => boolean;
  /**
   * Whether the call's W3C `baggage` metadata is read into its context; left out, the gRPC
   * server's `isBaggageTrusted`, and without one `PROPAGATION_TRUSTED_KINDS` of `@leyyo/core`
   * decides (none by default). A transport on another port sets its own (gRPC-Web on the HTTP
   * server takes the HTTP server's).
   */
  readonly isBaggageTrusted?: boolean;
}

/**
 * What the server answers a call with: the answer of a unary or client-streaming method, the
 * messages of a server-streaming or bidi one (written as they come; `failure` ends the call with
 * an error after them), or the failure. `metadata` are the response headers a provider sends
 * before the first message (keys in lower case): `content-language` of a call that set a
 * language of its own.
 */
export type GrpcOutcome =
  | {
      readonly ok: true;
      readonly message: Message;
      readonly metadata?: Readonly<Record<string, string>>;
    }
  | {
      readonly ok: true;
      readonly stream: GrpcStream;
      readonly metadata?: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly failure: GrpcFailure };

/** A service as a provider serves it: its methods that have a handler, and how to answer. */
export interface GrpcServiceRoute {
  readonly service: DescService;
  /** The methods to serve; the others are answered `UNIMPLEMENTED` by the library. */
  readonly methods: readonly DescMethod[];
  /** Answers a call; never throws. */
  handle(method: DescMethod, call: GrpcInbound): Promise<GrpcOutcome>;
}

/** Where the server listens once it started. */
export interface GrpcAddress {
  readonly host: string;
  readonly port: number;
}

/** Leyyo options of every gRPC server (`.grpc(...)`). */
export interface GrpcServerOptions {
  /** 50052 by default; 0 picks a free port. */
  readonly port?: number;
  /** `0.0.0.0` by default. */
  readonly host?: string;
  /** The largest request; 4 MB by default. A larger one is answered `RESOURCE_EXHAUSTED`. */
  readonly maxReceiveMessageBytes?: number;
  /** The largest answer; 4 MB by default. */
  readonly maxSendMessageBytes?: number;
  /** How long closing waits for the running calls before it cuts them; 10 000 by default. */
  readonly drainTimeoutMs?: number;
  /**
   * Whether the server answers the standard health protocol, `grpc.health.v1.Health`, for
   * Kubernetes `grpc:` probes; `true` by default.
   */
  readonly health?: boolean;
  /**
   * TLS for a server that takes calls from outside the cluster: its certificate and key, and `ca`
   * with `isClientCertRequired` for mutual TLS. Plaintext without it (TLS ends before the service).
   */
  readonly tls?: GrpcTls;
  /**
   * Whether the server answers the standard reflection protocol (`grpc.reflection.v1` and
   * `v1alpha`), so `grpcurl` and Postman read its services without the `.proto` files; `false` by
   * default, as it shows the whole schema to whoever reaches the port.
   */
  readonly reflection?: boolean;
  /**
   * Whether the context fields of a call's W3C `baggage` metadata are taken into its context
   * (`propagation.fromInbound`), so a caller can set the tenant, the flags or the locale of a
   * call: turn it on for an internal server whose callers are other services of the cluster.
   * Left out, `GRPC_SERVER_IS_BAGGAGE_TRUSTED` decides; without either, `PROPAGATION_TRUSTED_KINDS`
   * of `@leyyo/core` decides (none by default, so `grpc` calls are not trusted). The trace context
   * (`traceparent`) is read either way.
   */
  readonly isBaggageTrusted?: boolean;
}

/** Options a gRPC server setup collects, by setup method. */
export interface GrpcServerSetupOptions {
  readonly grpc?: GrpcServerOptions;
}

/** The setup of a gRPC server: `.grpc(...)`, the library's own method, `.attach()`. */
export class GrpcServerSetup<
  P extends GrpcServerProvider,
  O extends GrpcServerSetupOptions = GrpcServerSetupOptions,
> extends ProviderSetup<P, O> {
  /** The options every gRPC server takes. */
  grpc(options: GrpcServerOptions): this {
    return this.set('grpc', options);
  }
}

/** A positive whole number, or `undefined`. */
function positive(option: string, value: number | undefined, min = 1): number | undefined {
  if (value !== undefined && (!Number.isInteger(value) || value < min)) {
    throw new DeveloperError(
      'leyyo.grpc.invalid-options',
      `${option} must be a whole number of at least ${String(min)}`,
      {
        option,
        value,
        hint: `${option} is a whole number of at least ${String(min)} (ports, byte limits and milliseconds have no fractions).`,
        fix: `Give ${option} as a whole number in .grpc({ ${option}: ... }) of the server setup, e.g. GrpcJsServerProvider.create().grpc({ port: 50052 }), or leave it out for the default.`,
      },
    );
  }
  return value;
}

/**
 * The gRPC library the application serves its calls with (grpc-js, Connect), one per process, on
 * a port of its own (gRPC needs HTTP/2). The controllers, the contexts and the errors are Leyyo's;
 * the provider only takes calls in and writes their answers.
 * @see RFC 9113
 */
export abstract class GrpcServerProvider<N = unknown> extends Provider<N> {
  readonly area = 'grpc-server';
  readonly port: number;
  readonly host: string;
  readonly maxReceiveMessageBytes: number;
  readonly maxSendMessageBytes: number;
  readonly drainTimeoutMs: number;
  /** Whether the server answers `grpc.health.v1.Health`. */
  readonly health: boolean;
  /** The TLS of the server; plaintext without it. */
  readonly tls: GrpcTls | undefined;
  /** Whether the server answers the reflection protocol. */
  readonly reflection: boolean;
  private readonly _isBaggageTrusted: boolean | undefined;

  /**
   * Takes the technology, the name and the options every gRPC server shares.
   * @throws {DeveloperError} `leyyo.grpc.invalid-options`, `leyyo.grpc.invalid-tls`.
   */
  protected constructor(tech: string, name: string | undefined, options: GrpcServerOptions = {}) {
    super(tech, name);
    const port = positive('port', options.port, 0) ?? 50052;
    if (port > 65535) {
      throw new DeveloperError('leyyo.grpc.invalid-options', 'port must be at most 65535', {
        option: 'port',
        value: port,
        hint: 'A TCP port is 0 to 65535; 0 lets the system pick a free one.',
        fix: 'Give a port from 0 to 65535: GrpcJsServerProvider.create().grpc({ port: 50052 }), or leave port out for 50052.',
      });
    }
    this.port = port;
    this.host = options.host ?? '0.0.0.0';
    this.maxReceiveMessageBytes =
      positive('maxReceiveMessageBytes', options.maxReceiveMessageBytes) ?? 4_194_304;
    this.maxSendMessageBytes =
      positive('maxSendMessageBytes', options.maxSendMessageBytes) ?? 4_194_304;
    this.drainTimeoutMs = positive('drainTimeoutMs', options.drainTimeoutMs, 0) ?? 10_000;
    this.health = options.health ?? true;
    if (options.tls !== undefined) {
      grpcTlsTool.check(options.tls, 'server');
    }
    this.tls = options.tls;
    this.reflection = options.reflection ?? false;
    this._isBaggageTrusted = options.isBaggageTrusted;
  }

  /**
   * The server's own answer to whether it reads the `baggage` metadata of its callers into their
   * calls: `isBaggageTrusted` of the setup, else `GRPC_SERVER_IS_BAGGAGE_TRUSTED`, else
   * `undefined`, which leaves it to `PROPAGATION_TRUSTED_KINDS` of `@leyyo/core`
   * (`propagation.isTrusted`).
   */
  get isBaggageTrusted(): boolean | undefined {
    return (
      this._isBaggageTrusted ??
      (config.isLoaded ? config.get(GrpcServerConfig).isBaggageTrusted : undefined)
    );
  }

  /** Serves a service; called for every service before `listen`. */
  abstract addService(route: GrpcServiceRoute): void;

  /** Starts listening; the services are added by then. */
  abstract listen(): Promise<GrpcAddress>;

  /** Stops taking calls and drains running calls within `drainTimeoutMs` or the caller's smaller budget. */
  abstract close(timeoutMs?: number): Promise<void>;
}

provider.defineArea<GrpcServerProvider>({
  area: 'grpc-server',
  base: GrpcServerProvider,
  // The host mounts a server attached after its ready hook (record-39).
  onAttach: (server) => {
    grpcServerAttachWatch.added(server);
  },
});
