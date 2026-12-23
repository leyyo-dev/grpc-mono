import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { create, fromBinary, toBinary, type MessageShape } from '@bufbuild/protobuf';
import { config, Injectable, OnBootstrap, provider, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { grpcMetrics, grpcServer } from '@leyyo/grpc';
// The suite's controller of SuiteService joins every server this file starts.
import { SuiteService } from '@leyyo/grpc/testing';
import { ConnectServerProvider } from '@leyyo/grpc-connect';
import { grpcWeb, GrpcWebHost } from '@leyyo/grpc-web';
import {
  httpServer,
  HttpServerHost,
  MemoryHttpProvider,
  type HttpProviderRoute,
  type HttpReply,
  type HttpServerOptions,
} from '@leyyo/server';

afterEach(async () => {
  vi.restoreAllMocks();
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('http-server');
});

/** A gRPC-Web frame: its flag, its length and its bytes. */
function frame(flag: number, bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + bytes.length);
  out[0] = flag;
  new DataView(out.buffer).setUint32(1, bytes.length);
  out.set(bytes, 5);
  return out;
}

/** The frames of an answer: the messages (flag 0) and the trailers (flag 0x80). */
function framesOf(body: Uint8Array): { flag: number; bytes: Uint8Array }[] {
  const frames: { flag: number; bytes: Uint8Array }[] = [];
  let offset = 0;
  while (offset < body.length) {
    const length = new DataView(body.buffer, body.byteOffset + offset + 1, 4).getUint32(0);
    frames.push({ flag: body[offset] ?? 0, bytes: body.slice(offset + 5, offset + 5 + length) });
    offset += 5 + length;
  }
  return frames;
}

async function start(): Promise<MemoryHttpProvider> {
  const http = MemoryHttpProvider.create().http({ contextPath: 'orders-api' }).attach();
  ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
  grpcWeb.mount();
  grpcServer.mount();
  await grpcServer.listen();
  return http;
}

const getOrder = SuiteService.method.getOrder;

describe('gRPC-Web on the HTTP server', () => {
  test('[grpc-t128] a browser call of a unary method is answered with its message and trailers; the host adds the route at ready, so an HTTP server attached in a bootstrap hook is in time', async () => {
    @Injectable()
    class ServerSetup {
      // After the host on purpose: it has no bootstrap hook that could miss the server.
      @OnBootstrap({ after: [GrpcWebHost] })
      attach(): void {
        MemoryHttpProvider.create().http({ contextPath: 'orders-api' }).attach();
      }
    }
    const lifecycle = testTool.lifecycle([HttpServerHost, GrpcWebHost, ServerSetup]);
    await lifecycle.start();
    try {
      assert.equal(grpcWeb.path, '/orders-api/grpc-web/:service/:method');
      assert.ok(httpServer.routes.some((r) => r.path === grpcWeb.path));
    } finally {
      await lifecycle.stop();
    }
    await testResets.$testRun();
    provider.$testClear('http-server');
    assert.equal(grpcWeb.path, undefined);

    const http = await start();
    assert.equal(grpcWeb.path, '/orders-api/grpc-web/:service/:method');
    const reply = await http.inject({
      method: 'POST',
      path: `/orders-api/grpc-web/${SuiteService.typeName}/GetOrder`,
      headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' },
      body: frame(0, toBinary(getOrder.input, create(getOrder.input, { orderId: 7n }))),
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.contentType, 'application/grpc-web+proto');
    const [message, trailers] = framesOf(reply.body as Uint8Array);
    assert.equal(message?.flag, 0);
    assert.equal(fromBinary(getOrder.output, message.bytes).id, 7n);
    assert.equal(trailers?.flag, 0x80);
    assert.ok(new TextDecoder().decode(trailers.bytes).includes('grpc-status: 0'));
  });

  test('[grpc-t129] an error of the handler is a grpc-status in the answer; an unknown method is 404', async () => {
    const http = await start();
    const locked = await http.inject({
      method: 'POST',
      path: `/orders-api/grpc-web/${SuiteService.typeName}/GetOrder`,
      headers: { 'content-type': 'application/grpc-web+proto' },
      body: frame(0, toBinary(getOrder.input, create(getOrder.input, { orderId: 13n }))),
    });
    const text = new TextDecoder().decode(
      (locked.body as Uint8Array | undefined) ?? new Uint8Array(),
    );
    const status = locked.headers['grpc-status'] ?? /grpc-status: (\d+)/.exec(text)?.[1];
    assert.notEqual(status, '0');
    assert.notEqual(status, undefined);
    const missing = await http.inject({
      method: 'POST',
      path: '/orders-api/grpc-web/no.Such/Thing',
      headers: { 'content-type': 'application/grpc-web+proto' },
      body: frame(0, new Uint8Array()),
    });
    assert.equal(missing.status, 404);
  });

  test("[grpc-t130] the caller's address reaches the handler; the message limits of the gRPC server hold", async () => {
    const routes: HttpProviderRoute[] = [];
    const addRoute = httpServer.addRoute.bind(httpServer);
    vi.spyOn(httpServer, 'addRoute').mockImplementation((route) => {
      routes.push(route);
      addRoute(route);
    });
    MemoryHttpProvider.create().http({ contextPath: 'orders-api' }).attach();
    ConnectServerProvider.create()
      .grpc({ port: 0, host: '127.0.0.1', maxReceiveMessageBytes: 64 })
      .attach();
    grpcWeb.mount();
    grpcServer.mount();
    await grpcServer.listen();
    const [route] = routes;
    assert.notEqual(route, undefined);
    if (route === undefined) {
      return;
    }
    const call = (method: string, body: Uint8Array): Promise<HttpReply> =>
      route.handle({
        method: 'POST',
        path: `/orders-api/grpc-web/${SuiteService.typeName}/${method}`,
        params: { service: SuiteService.typeName, method },
        query: {},
        headers: { 'content-type': 'application/grpc-web+proto' },
        body,
        files: {},
        ip: '10.0.0.7',
        peer: '10.0.0.7',
      });
    const trace = SuiteService.method.trace;
    const reply = await call('Trace', frame(0, toBinary(trace.input, create(trace.input, {}))));
    const [message] = framesOf(reply.body as Uint8Array);
    const traced = fromBinary(trace.output, message?.bytes ?? new Uint8Array());
    assert.equal(traced.metadata['suite-request-ip'], '10.0.0.7');
    // A request above maxReceiveMessageBytes is refused: RESOURCE_EXHAUSTED.
    const big = toBinary(getOrder.input, create(getOrder.input, { orderId: 7n }));
    const padded = frame(0, new Uint8Array([...big, ...new Uint8Array(100)]));
    const refused = await call('GetOrder', padded);
    const text = new TextDecoder().decode(
      (refused.body as Uint8Array | undefined) ?? new Uint8Array(),
    );
    assert.equal(refused.headers['grpc-status'] ?? /grpc-status: (\d+)/.exec(text)?.[1], '8');
  });
});

/**
 * Starts the servers like `start`, with these options of the HTTP server, and gives a way to call
 * the route of gRPC-Web as the HTTP server does, without reading the answer to its end.
 */
async function startRoute(
  http: HttpServerOptions = {},
): Promise<
  (method: string, body: Uint8Array, headers?: Record<string, string>) => Promise<HttpReply>
> {
  const routes: HttpProviderRoute[] = [];
  const addRoute = httpServer.addRoute.bind(httpServer);
  vi.spyOn(httpServer, 'addRoute').mockImplementation((route) => {
    routes.push(route);
    addRoute(route);
  });
  MemoryHttpProvider.create()
    .http({ contextPath: 'orders-api', ...http })
    .attach();
  ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
  grpcWeb.mount();
  grpcServer.mount();
  await grpcServer.listen();
  return (method, body, headers = {}) => {
    const [route] = routes;
    if (route === undefined) {
      return Promise.reject(new Error('the route of gRPC-Web is not mounted'));
    }
    return route.handle({
      method: 'POST',
      path: `/orders-api/grpc-web/${SuiteService.typeName}/${method}`,
      params: { service: SuiteService.typeName, method },
      query: {},
      headers: { 'content-type': 'application/grpc-web+proto', ...headers },
      body,
      files: {},
    });
  };
}

/** Settles with `promise`, or rejects after `ms`: a call that never answers fails the test. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      setTimeout(() => {
        reject(new Error(`no answer within ${String(ms)} ms`));
      }, ms);
    }),
  ]);
}

const watch = SuiteService.method.watch;
const trace = SuiteService.method.trace;

describe('gRPC-Web streams and guards', () => {
  test("[grpc-t155] the peer is the HTTP request's peer, never its ip or a client's X-Forwarded-For", async () => {
    const routes: HttpProviderRoute[] = [];
    const addRoute = httpServer.addRoute.bind(httpServer);
    vi.spyOn(httpServer, 'addRoute').mockImplementation((route) => {
      routes.push(route);
      addRoute(route);
    });
    await start();
    const route = routes.find((r) => r.path.includes('grpc-web'));
    assert.notEqual(route, undefined);
    const trace = SuiteService.method.trace;
    const reply = await route?.handle({
      method: 'POST',
      path: `/orders-api/grpc-web/${SuiteService.typeName}/Trace`,
      params: { service: SuiteService.typeName, method: 'Trace' },
      query: {},
      headers: {
        'content-type': 'application/grpc-web+proto',
        'x-forwarded-for': '203.0.113.7',
      },
      body: frame(0, toBinary(trace.input, create(trace.input, {}))),
      files: {},
      // A framework that trusts proxies takes `ip` from the client's X-Forwarded-For.
      ip: '203.0.113.7',
      peer: '10.0.0.7',
    });
    const [message] = framesOf(reply?.body as Uint8Array);
    const traced = fromBinary(trace.output, message?.bytes ?? new Uint8Array());
    assert.equal(traced.metadata['suite-request-peer'], '10.0.0.7');
    assert.equal(traced.metadata['suite-request-ip'], '10.0.0.7');
  });

  test('[grpc-t131] a server stream sends its frames before it ends and stops when the client leaves', async () => {
    const handled = vi.spyOn(grpcMetrics, 'handled');
    const call = await startRoute();
    // An endless stream: count 0 sends a message every 20 ms until the call ends.
    const reply = await within(
      call(
        'Watch',
        frame(0, toBinary(watch.input, create(watch.input, { orderId: 4n, count: 0 }))),
      ),
      2_000,
    );
    assert.equal(reply.status, 200);
    assert.equal(reply.stream?.contentType, 'application/grpc-web+proto');
    const chunks = reply.stream.chunks[Symbol.asyncIterator]();
    let read = new Uint8Array();
    while (framesOf(read).filter((f) => f.flag === 0).length < 2) {
      const next = await within(chunks.next(), 2_000);
      assert.equal(next.done, false);
      read = new Uint8Array([...read, ...(next.value as Uint8Array)]);
    }
    const [first] = framesOf(read);
    assert.equal(fromBinary(watch.output, first?.bytes ?? new Uint8Array()).id, 4n);
    // The client goes away: the HTTP server ends the frames (Readable.from → return()).
    await chunks.return?.();
    await vi.waitFor(() => {
      assert.equal(
        handled.mock.calls.some(([, method]) => method === 'Watch'),
        true,
      );
    });
  });

  test('[grpc-t132] a mount after a close serves the new routes, also when as many as before', async () => {
    const call = await startRoute();
    const getOrderBody = frame(
      0,
      toBinary(getOrder.input, create(getOrder.input, { orderId: 7n })),
    );
    assert.equal((await call('GetOrder', getOrderBody)).status, 200);
    await grpcServer.close();
    grpcServer.mount();
    const [route] = grpcServer.routes;
    assert.notEqual(route, undefined);
    if (route === undefined) {
      return;
    }
    const handle = vi.spyOn(route, 'handle');
    assert.equal((await call('GetOrder', getOrderBody)).status, 200);
    assert.ok(handle.mock.calls.length > 0);
  });

  test("[grpc-t133] the caller's baggage is read only when the HTTP server trusts its callers", async () => {
    const tenantOf = (reply: HttpReply): string | undefined => {
      const [message] = framesOf(reply.body as Uint8Array);
      return fromBinary(trace.output, message?.bytes ?? new Uint8Array()).metadata['suite-tenant'];
    };
    const body = frame(0, toBinary(trace.input, create(trace.input, {})));
    const baggage = { baggage: 'leyyo.grpc.suite.Tenant.tenantId=%22t-w%22' };
    const untrusted = await startRoute();
    assert.equal(tenantOf(await untrusted('Trace', body, baggage)), '');
    await grpcServer.close();
    await testResets.$testRun();
    provider.$testClear('grpc-server');
    provider.$testClear('http-server');
    vi.restoreAllMocks();
    const trusted = await startRoute({ isBaggageTrusted: true });
    assert.equal(tenantOf(await trusted('Trace', body, baggage)), 't-w');
  });

  test('[grpc-t134] a request is read within the body limit of the HTTP server when it is smaller', async () => {
    const call = await startRoute({ bodyLimitBytes: 64 });
    const big = toBinary(getOrder.input, create(getOrder.input, { orderId: 7n }));
    const refused = await call(
      'GetOrder',
      frame(0, new Uint8Array([...big, ...new Uint8Array(100)])),
    );
    const text = new TextDecoder().decode(
      (refused.body as Uint8Array | undefined) ?? new Uint8Array(),
    );
    assert.equal(refused.headers['grpc-status'] ?? /grpc-status: (\d+)/.exec(text)?.[1], '8');
  });

  test('[grpc-t135] a call that set a language names it in Content-Language; one without names none', async () => {
    const http = await start();
    const ask = (headers: Record<string, string>): Promise<HttpReply> =>
      http.inject({
        method: 'POST',
        path: `/orders-api/grpc-web/${SuiteService.typeName}/GetOrder`,
        headers: { 'content-type': 'application/grpc-web+proto', ...headers },
        body: frame(0, toBinary(getOrder.input, create(getOrder.input, { orderId: 7n }))),
      });
    assert.equal((await ask({ 'accept-language': 'tr' })).headers['content-language'], 'tr');
    assert.equal((await ask({})).headers['content-language'], undefined);
  });

  test('[grpc-t136] without a setting of its own, PROPAGATION_TRUSTED_KINDS decides; grpc never opens gRPC-Web', async () => {
    const baggage = { baggage: 'leyyo.grpc.suite.Tenant.tenantId=%22t-k%22' };
    const body = frame(0, toBinary(trace.input, create(trace.input, {})));
    // Neither the HTTP server nor the gRPC server of startRoute sets isBaggageTrusted.
    const web = await startRoute();
    const route = grpcServer.routes.find((r) => r.service.typeName === SuiteService.typeName);
    const direct = async (): Promise<string | undefined> => {
      const outcome = await route?.handle(trace, {
        message: create(trace.input, {}),
        metadata: baggage,
        signal: new AbortController().signal,
      });
      assert.ok(outcome?.ok === true && 'message' in outcome);
      return (outcome.message as MessageShape<typeof trace.output>).metadata['suite-tenant'];
    };
    const viaWeb = async (): Promise<string | undefined> => {
      const [message] = framesOf((await web('Trace', body, baggage)).body as Uint8Array);
      return fromBinary(trace.output, message?.bytes ?? new Uint8Array()).metadata['suite-tenant'];
    };
    try {
      assert.equal(await direct(), '');
      assert.equal(await viaWeb(), '');
      config.load({ sources: [testTool.source({ PROPAGATION_TRUSTED_KINDS: 'grpc' }, 'env')] });
      assert.equal(await direct(), 't-k');
      // A browser's call is as trusted as the HTTP server's routes: the grpc kind does not count.
      assert.equal(await viaWeb(), '');
    } finally {
      config.$testReset();
    }
  });
});
