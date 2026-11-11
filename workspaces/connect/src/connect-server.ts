import {
  createSecureServer,
  createServer,
  type Http2SecureServer,
  type Http2Server,
  type ServerHttp2Session,
} from 'node:http2';
import type { AddressInfo } from 'node:net';
import { logger, type ProviderFactory } from '@leyyo/core';
import {
  GrpcServerProvider,
  GrpcServerSetup,
  type GrpcAddress,
  type GrpcServerSetupOptions,
  type GrpcServiceRoute,
} from '@leyyo/grpc';
import type { ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter, type ConnectNodeAdapterOptions } from '@connectrpc/connect-node';
import { connectServices } from './connect-services.ts';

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
}
