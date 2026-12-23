import {
  asl,
  config,
  Injectable,
  OnReady,
  propagation,
  provider,
  setupError,
  testResets,
} from '@leyyo/core';
import { GrpcServerProvider, grpcServer, type GrpcServiceRoute } from '@leyyo/grpc';
import { connectServices } from '@leyyo/grpc-connect';
import {
  HttpServerHost,
  HttpServerProvider,
  httpServer,
  type HttpReply,
  type HttpRequest,
} from '@leyyo/server';
import { createConnectRouter, createContextValues } from '@connectrpc/connect';
import type { UniversalHandler, UniversalServerResponse } from '@connectrpc/connect/protocol';
import { GrpcWebConfig } from './config/grpc-web.config.ts';

/** The largest message read or written without a gRPC server provider: 4 MiB, gRPC's default. */
const DEFAULT_MAX_BYTES = 4_194_304;

/**
 * Serves the gRPC services of `@leyyo/grpc` as gRPC-Web on the port of the HTTP server.
 *
 * - A server-streaming (or bidi) method's frames go out as they come, the trailers frame last; a
 *   client that goes away aborts the handler's signal at once, so an endless stream ends with it.
 * - A request is read within the smaller of `maxReceiveMessageBytes` of the gRPC server (4 MiB by
 *   default) and `bodyLimitBytes` of the HTTP server (1 MiB by default): the HTTP server reads the
 *   body before the route, so one above its `bodyLimitBytes` is answered 413 by it (an HTTP
 *   error, which a gRPC-Web client sees as `UNKNOWN`), one above the gRPC limit within it
 *   `RESOURCE_EXHAUSTED`. Raise `.http({ bodyLimitBytes })` for larger gRPC-Web requests.
 * - The caller's W3C `baggage` is read into the call only when the HTTP server trusts its callers,
 *   as for its own routes: `isBaggageTrusted` of `.http(...)`, else `SERVER_IS_BAGGAGE_TRUSTED`;
 *   without either, `PROPAGATION_TRUSTED_KINDS` of `@leyyo/core` decides for the `http` kind
 *   (none by default). The gRPC server's own setting and the `grpc` kind do not count here. The
 *   trace context is read either way.
 * @see gRPC-Web
 */
export interface GrpcWeb {
  /** The full path of the route: `/orders-api/grpc-web/:service/:method`; once mounted. */
  readonly path: string | undefined;
  /**
   * Adds the route of gRPC-Web to the HTTP server; `GrpcWebHost` does it at `ready`, before
   * `HttpServerHost` mounts.
   * @throws {DeveloperError} `leyyo.grpc.web.no-server` without an HTTP server.
   */
  mount(): void;
  /** Forgets the route and the router. Only for tests. */
  $testReset(): void;
}

class GrpcWebImpl implements GrpcWeb {
  private _path: string | undefined;
  private _handlers: Map<string, UniversalHandler> | undefined;
  /** The routes and the gRPC server the handlers were built from. */
  private _builtFrom: { routes: readonly GrpcServiceRoute[]; server: unknown } | undefined;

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
    this._builtFrom = undefined;
  }

  /**
   * Whether the baggage of a browser's call is taken: the HTTP server's own setting, else
   * `propagation.isTrusted` for the `http` kind, as for the HTTP server's own routes. The route
   * runs outside a call context, so the kind is given by a context of its own.
   */
  private _isBaggageTrusted(http: HttpServerProvider | undefined): boolean {
    const own = http?.isBaggageTrusted;
    return own ?? asl.run('http', () => propagation.isTrusted());
  }

  /**
   * Answers one call: the handler of its method, its body read; a unary answer as bytes, the
   * frames of a server stream as they come.
   */
  private async _answer(request: HttpRequest): Promise<HttpReply> {
    const handler = this._handlersOf().get(
      `/${request.params['service'] ?? ''}/${request.params['method'] ?? ''}`,
    );
    if (handler === undefined) {
      return { status: 404, headers: {}, body: undefined };
    }
    const bytes = request.body instanceof Uint8Array ? request.body : new Uint8Array();
    // The handler's signal aborts on the deadline (grpc-timeout), when a stream's client goes
    // away (the server stops reading its frames) and once the answer is read.
    const done = new AbortController();
    const http = provider.find(HttpServerProvider);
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
        contextValues: createContextValues()
          // The socket's address, never `ip`: a framework's trust-proxy setting takes that one from
          // the client's `X-Forwarded-For`.
          .set(connectServices.peerKey, request.peer)
          // A browser's call comes through the public HTTP server: its baggage only as trusted
          // as the server's own routes take it (the HTTP server's setting, else the core's rule
          // for the `http` kind), never by the gRPC server's setting or the `grpc` kind.
          .set(connectServices.baggageTrustKey, this._isBaggageTrusted(http)),
      });
    } catch (e) {
      done.abort();
      throw e;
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
    const kind = handler.method.methodKind;
    if (response.body !== undefined && (kind === 'server_streaming' || kind === 'bidi_streaming')) {
      // gRPC-Web streams over HTTP/1.1: each frame is written as it comes, the trailers frame
      // last; nothing is held in memory and an endless stream answers from its first message.
      return {
        status: response.status,
        headers,
        body: undefined,
        stream: {
          format: 'bytes',
          contentType: contentType ?? 'application/grpc-web+proto',
          chunks: this._frames(response.body, done),
          stop: () => {
            done.abort();
          },
        },
      };
    }
    const chunks: Uint8Array[] = [];
    try {
      // A unary answer is one message within writeMaxBytes, and its trailers.
      for await (const chunk of response.body ?? []) {
        chunks.push(chunk);
      }
    } finally {
      done.abort();
    }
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

  /**
   * The frames of a server stream for the HTTP server to write as they come. The server ends
   * them (`return()`, or `throw()` with the reason) when the client goes away; that aborts the
   * handler at once, also while it waits for its next message, which an async generator could
   * only see after that message.
   */
  private _frames(
    body: AsyncIterable<Uint8Array>,
    done: AbortController,
  ): AsyncIterableIterator<Uint8Array> {
    const source = body[Symbol.asyncIterator]();
    const end = (): Promise<IteratorResult<Uint8Array>> => {
      done.abort();
      // Connect's own iterator ends with the aborted signal; its return() only tidies up.
      source.return?.().catch(() => undefined);
      return Promise.resolve({ done: true, value: undefined });
    };
    const frames: AsyncIterableIterator<Uint8Array> = {
      [Symbol.asyncIterator]: () => frames,
      next: async () => {
        try {
          const result = await source.next();
          if (result.done === true) {
            done.abort();
          }
          return result;
        } catch (e) {
          done.abort();
          throw e;
        }
      },
      return: end,
      throw: end,
    };
    return frames;
  }

  /**
   * The handlers of the mounted services by their path, built again whenever the routes or the
   * gRPC server change (a mount after a close gives new routes, maybe as many as before).
   */
  private _handlersOf(): Map<string, UniversalHandler> {
    const routes = grpcServer.routes;
    const server = provider.find(GrpcServerProvider);
    const built = this._builtFrom;
    const isStale =
      built === undefined ||
      built.server !== server ||
      built.routes.length !== routes.length ||
      routes.some((r, index) => built.routes[index] !== r);
    if (this._handlers === undefined || isStale) {
      // The message limits of the gRPC server (4 MiB each by default) hold for gRPC-Web too,
      // within the body limit of the HTTP server, which reads the request first.
      const bodyLimit = provider.find(HttpServerProvider)?.bodyLimitBytes;
      const readMax = server?.maxReceiveMessageBytes ?? DEFAULT_MAX_BYTES;
      const router = createConnectRouter({
        grpc: false,
        connect: false,
        grpcWeb: true,
        readMaxBytes: bodyLimit === undefined ? readMax : Math.min(readMax, bodyLimit),
        writeMaxBytes: server?.maxSendMessageBytes ?? DEFAULT_MAX_BYTES,
      });
      for (const route of routes) {
        router.service(route.service, connectServices.implement(route));
      }
      this._handlers = new Map(router.handlers.map((h) => [h.requestPath, h]));
      this._builtFrom = { routes: [...routes], server };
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
 * Puts gRPC-Web into the lifecycle: its route joins the HTTP server when the application gets
 * ready, before `HttpServerHost` mounts the routes and long before the server listens; importing
 * the package is the whole setup. It has no bootstrap hook, like the document hosts of
 * leyyo/doc-mono, so an HTTP server attached in any bootstrap hook is in time (record-39).
 */
@Injectable()
export class GrpcWebHost {
  /** Adds the route of gRPC-Web to the HTTP server. */
  @OnReady({ before: [HttpServerHost] })
  mount(): void {
    grpcWeb.mount();
  }
}
