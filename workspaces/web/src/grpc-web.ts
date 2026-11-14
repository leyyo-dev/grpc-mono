import {
  Config,
  config,
  Field,
  Injectable,
  OnBootstrap,
  provider,
  setupError,
  testResets,
} from '@leyyo/core';
import { GrpcServerProvider, grpcServer } from '@leyyo/grpc';
import { connectServices } from '@leyyo/grpc-connect';
import { HttpServerProvider, httpServer, type HttpReply, type HttpRequest } from '@leyyo/server';
import { createConnectRouter, createContextValues } from '@connectrpc/connect';
import type { UniversalHandler, UniversalServerResponse } from '@connectrpc/connect/protocol';

/** The largest message read or written without a gRPC server provider: 4 MiB, gRPC's default. */
const DEFAULT_MAX_BYTES = 4_194_304;

/**
 * `GRPC_WEB_PATH`: the path below the context path that the gRPC-Web calls go to (`grpc-web`),
 * so a browser calls `/{basic-name}/grpc-web/orders.v1.OrderService/GetOrder`.
 */
@Config('leyyo.grpc.GrpcWebConfig', { prefix: 'GRPC_WEB' })
export class GrpcWebConfig {
  @Field('text') path = 'grpc-web';
}

/** Serves the gRPC services of `@leyyo/grpc` as gRPC-Web on the port of the HTTP server. */
export interface GrpcWeb {
  /** The full path of the route: `/orders-api/grpc-web/:service/:method`; once mounted. */
  readonly path: string | undefined;
  /**
   * Adds the route of gRPC-Web to the HTTP server; `GrpcWebHost` does it at bootstrap.
   * @throws {DeveloperError} `leyyo.grpc.web.no-server` without an HTTP server.
   */
  mount(): void;
  /** Forgets the route and the router. Only for tests. */
  $testReset(): void;
}

class GrpcWebImpl implements GrpcWeb {
  private _path: string | undefined;
  private _handlers: Map<string, UniversalHandler> | undefined;
  private _routeCount = -1;

  get path(): string | undefined {
    return this._path;
  }

  mount(): void {
    const server = provider.find(HttpServerProvider);
    if (server === undefined) {
      throw setupError(
        'leyyo.grpc.web.no-server',
        'gRPC-Web needs the HTTP server of @leyyo/server',
        {
          hint: 'gRPC-Web answers on the port of the HTTP server (HTTP/1.1, through the gateway or the Ingress); without one nothing takes the calls of the browsers.',
          fix: 'Attach an HTTP server at the start of the application, e.g. FastifyProvider.create().http({ contextPath: "orders-api" }).attach(), or leave @leyyo/grpc-web out.',
        },
      );
    }
    const below = (config.isLoaded ? config.get(GrpcWebConfig) : new GrpcWebConfig()).path;
    const path = `${server.contextPath}/${below.replace(/^\/+|\/+$/g, '')}/:service/:method`;
    httpServer.addRoute({
      method: 'POST',
      path,
      handle: (request) => this._answer(request),
    });
    this._path = path;
  }

  $testReset(): void {
    this._path = undefined;
    this._handlers = undefined;
    this._routeCount = -1;
  }

  /** Answers one call: the handler of its method, its body read, its answer as bytes. */
  private async _answer(request: HttpRequest): Promise<HttpReply> {
    const handler = this._handlersOf().get(
      `/${request.params['service'] ?? ''}/${request.params['method'] ?? ''}`,
    );
    if (handler === undefined) {
      return { status: 404, headers: {}, body: undefined };
    }
    const bytes = request.body instanceof Uint8Array ? request.body : new Uint8Array();
    // The HTTP request of @leyyo/server has no signal of the client going away; the handler's
    // signal aborts on the deadline (grpc-timeout, Connect's own) and once the answer is read.
    const done = new AbortController();
    const chunks: Uint8Array[] = [];
    let response: UniversalServerResponse;
    try {
      response = await handler({
        httpVersion: '1.1',
        url: `http://localhost${request.path}`,
        method: 'POST',
        header: new Headers(request.headers),
        body: (async function* (): AsyncIterable<Uint8Array> {
          await Promise.resolve();
          yield bytes;
        })(),
        signal: done.signal,
        contextValues: createContextValues().set(connectServices.peerKey, request.ip),
      });
      // The reply of @leyyo/server streams text only, so the frames of a server stream are read
      // to the end and sent as one body; writeMaxBytes bounds each message.
      for await (const chunk of response.body ?? []) {
        chunks.push(chunk);
      }
    } finally {
      done.abort();
    }
    const headers: Record<string, string> = {};
    response.header?.forEach((value, key) => {
      headers[key] = value;
    });
    response.trailer?.forEach((value, key) => {
      headers[key] = value;
    });
    const contentType = headers['content-type'];
    delete headers['content-type'];
    const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.length;
    }
    return {
      status: response.status,
      headers,
      body,
      ...(contentType === undefined ? {} : { contentType }),
    };
  }

  /** The handlers of the mounted services by their path, built once they are mounted. */
  private _handlersOf(): Map<string, UniversalHandler> {
    const routes = grpcServer.routes;
    if (this._handlers === undefined || this._routeCount !== routes.length) {
      // The message limits of the gRPC server (4 MiB each by default) hold for gRPC-Web too.
      const server = provider.find(GrpcServerProvider);
      const router = createConnectRouter({
        grpc: false,
        connect: false,
        grpcWeb: true,
        readMaxBytes: server?.maxReceiveMessageBytes ?? DEFAULT_MAX_BYTES,
        writeMaxBytes: server?.maxSendMessageBytes ?? DEFAULT_MAX_BYTES,
      });
      for (const route of routes) {
        router.service(route.service, connectServices.implement(route));
      }
      this._handlers = new Map(router.handlers.map((h) => [h.requestPath, h]));
      this._routeCount = routes.length;
    }
    return this._handlers;
  }
}

/** Serves the gRPC services as gRPC-Web on the port of the HTTP server. */
export const grpcWeb: GrpcWeb = new GrpcWebImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.grpc.web', () => {
  grpcWeb.$testReset();
});

/**
 * Puts gRPC-Web into the lifecycle: its route joins the HTTP server at bootstrap, before the
 * server listens; importing the package is the whole setup.
 */
@Injectable()
export class GrpcWebHost {
  /** Adds the route of gRPC-Web to the HTTP server. */
  @OnBootstrap()
  mount(): void {
    grpcWeb.mount();
  }
}
