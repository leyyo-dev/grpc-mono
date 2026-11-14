import { afterEach, describe, expect, it, vi } from 'vitest';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { provider, testResets } from '@leyyo/core';
import { grpcServer } from '@leyyo/grpc';
// The suite's controller of SuiteService joins every server this file starts.
import { SuiteService } from '@leyyo/grpc/testing';
import { ConnectServerProvider } from '@leyyo/grpc-connect';
import { grpcWeb } from '@leyyo/grpc-web';
import {
  httpServer,
  MemoryHttpProvider,
  type HttpProviderRoute,
  type HttpReply,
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

describe('[1.2] gRPC-Web on the HTTP server', () => {
  it('[1.2.1] a browser call of a unary method is answered with its message and trailers', async () => {
    const http = await start();
    expect(grpcWeb.path).toBe('/orders-api/grpc-web/:service/:method');
    const reply = await http.inject({
      method: 'POST',
      path: `/orders-api/grpc-web/${SuiteService.typeName}/GetOrder`,
      headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' },
      body: frame(0, toBinary(getOrder.input, create(getOrder.input, { orderId: 7n }))),
    });
    expect(reply.status).toBe(200);
    expect(reply.contentType).toBe('application/grpc-web+proto');
    const [message, trailers] = framesOf(reply.body as Uint8Array);
    expect(message?.flag).toBe(0);
    expect(fromBinary(getOrder.output, message?.bytes ?? new Uint8Array()).id).toBe(7n);
    expect(trailers?.flag).toBe(0x80);
    expect(new TextDecoder().decode(trailers?.bytes)).toContain('grpc-status: 0');
  });

  it('[1.2.2] an error of the handler is a grpc-status in the answer; an unknown method is 404', async () => {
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
    expect(status).not.toBe('0');
    expect(status).toBeDefined();
    const missing = await http.inject({
      method: 'POST',
      path: '/orders-api/grpc-web/no.Such/Thing',
      headers: { 'content-type': 'application/grpc-web+proto' },
      body: frame(0, new Uint8Array()),
    });
    expect(missing.status).toBe(404);
  });

  it("[1.2.3] the caller's address reaches the handler; the message limits of the gRPC server hold", async () => {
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
    expect(route).toBeDefined();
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
      });
    const trace = SuiteService.method.trace;
    const reply = await call('Trace', frame(0, toBinary(trace.input, create(trace.input, {}))));
    const [message] = framesOf(reply.body as Uint8Array);
    const traced = fromBinary(trace.output, message?.bytes ?? new Uint8Array());
    expect(traced.metadata['suite-request-ip']).toBe('10.0.0.7');
    // A request above maxReceiveMessageBytes is refused: RESOURCE_EXHAUSTED.
    const big = toBinary(getOrder.input, create(getOrder.input, { orderId: 7n }));
    const padded = frame(0, new Uint8Array([...big, ...new Uint8Array(100)]));
    const refused = await call('GetOrder', padded);
    const text = new TextDecoder().decode(
      (refused.body as Uint8Array | undefined) ?? new Uint8Array(),
    );
    expect(refused.headers['grpc-status'] ?? /grpc-status: (\d+)/.exec(text)?.[1]).toBe('8');
  });
});
