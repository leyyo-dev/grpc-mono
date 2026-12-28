import { DeveloperError, logger, type ProviderFactory } from '@leyyo/core';
import {
  createSecureServer,
  createServer,
  type Http2SecureServer,
  type Http2Server,
  type ServerHttp2Session,
} from 'node:http2';
import type { AddressInfo } from 'node:net';
import {
  GrpcServerProvider,
  GrpcServerSetup,
  type GrpcAddress,
  type GrpcServerSetupOptions,
  type GrpcServiceRoute,
} from '@leyyo/grpc';
import { createContextValues, type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter, type ConnectNodeAdapterOptions } from '@connectrpc/connect-node';
import { connectServices } from './connect-services.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('ConnectServerProvider'));

/** Options of `.connect(...)`: those of Connect's Node adapter, without the routes, and Leyyo's. */
export interface ConnectServerOptions extends Omit<ConnectNodeAdapterOptions, 'routes'> {
  /**
   * How long an HTTP/2 connection may stay without any activity (no frame read or written)
   * before the server closes it (`setTimeout` of the HTTP/2 server); 300 000 (5 minutes) by
   * default, `0` turns it off. It bounds the connections a client opens and leaves idle. A
   * server stream that sends nothing for longer is cut too: send a message in time, or raise it.
   */
  readonly idleTimeoutMs?: number;
}

/** How long an HTTP/2 connection may stay idle by default: 5 minutes. */
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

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

/**
 * Serves the controllers of `@leyyo/grpc` with Connect-ES on `node:http2`, on a port of its own:
 * `ConnectServerProvider.create().connect({ grpcWeb: false }).grpc({ port: 50052 }).attach()`. It
 * speaks gRPC, and gRPC-Web and the Connect protocol unless they are turned off. `native` is the
 * HTTP/2 server.
 * @see RFC 9113
 * @see gRPC-Web
 */
export class ConnectServerProvider extends GrpcServerProvider<Http2Server> {
  readonly native: Http2Server | Http2SecureServer;
  private readonly _routes: ((router: ConnectRouter) => void)[] = [];
  private readonly _sessions = new Set<ServerHttp2Session>();
  private readonly _options: Omit<ConnectServerOptions, 'idleTimeoutMs'>;
  /** How long a connection may stay idle; 0 for no limit. */
  readonly idleTimeoutMs: number;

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
      log.warn('connect options are overridden by the leyyo grpc options', {
        options: overridden,
      });
    }
    const { idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, ...adapter } = given;
    if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new DeveloperError(
        'leyyo.grpc.invalid-options',
        'idleTimeoutMs must be a whole number of at least 0',
        {
          option: 'idleTimeoutMs',
          value: idleTimeoutMs,
          hint: 'idleTimeoutMs is the milliseconds an HTTP/2 connection may stay idle; 0 turns the limit off.',
          fix: 'Give it as a whole number: ConnectServerProvider.create().connect({ idleTimeoutMs: 300_000 }), or leave it out for 5 minutes.',
        },
      );
    }
    this.idleTimeoutMs = idleTimeoutMs;
    this._options = adapter;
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
    // An idle session is destroyed after it (Node's default without a 'timeout' listener), so
    // connections left open by clients do not pile up.
    this.native.setTimeout(this.idleTimeoutMs);
    this.native.on('session', (session) => {
      this._sessions.add(session);
      session.once('close', () => this._sessions.delete(session));
    });
  }

  /** Whether a stop past its drain time cut the running calls. */
  private _isForced = false;

  /** Serves the methods of the route. */
  addService(route: GrpcServiceRoute): void {
    const implementation = connectServices.implement(route);
    this._routes.push((router) => {
      // The handlers take and give the messages of their method; Connect checks nothing more.
      router.service(route.service, implementation);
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
        // The socket's address is the call's peer (`CALL_REQUEST.peer`), beside the values the
        // given `contextValues` sets; no header can change it.
        contextValues: (request) => {
          const values = this._options.contextValues?.(request) ?? createContextValues();
          values.set(connectServices.serverCutKey, () => this._isForced);
          const peer = request.socket.remoteAddress;
          return peer === undefined ? values : values.set(connectServices.peerKey, peer);
        },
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
        // An error of the listening server (EMFILE on accept) must never be left without a
        // listener: Node would throw it as an uncaught exception, which ends the process.
        this.native.on('error', (e: unknown) => {
          log.error('grpc server error', e, {
            host: this.host,
            port: this.port,
          });
        });
        resolve({ host: this.host, port: (this.native.address() as AddressInfo).port });
      });
    });
  }

  /** Waits for the running calls, at most `drainTimeoutMs`, then cuts the rest. */
  close(timeoutMs = this.drainTimeoutMs): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          this._isForced = true;
          for (const session of this._sessions) {
            session.destroy();
          }
        },
        Math.min(this.drainTimeoutMs, timeoutMs),
      );
      this.native.close(() => {
        clearTimeout(timer);
        resolve();
      });
      for (const session of this._sessions) {
        session.close();
      }
    });
  }
}
