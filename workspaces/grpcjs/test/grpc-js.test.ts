import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { create, type Message } from '@bufbuild/protobuf';
import { config, provider, ServiceUnavailableError, Logger } from '@leyyo/core';
import {
  GrpcClient,
  GrpcClientProvider,
  grpcServer,
  type GrpcOutcome,
  type GrpcServiceRoute,
} from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { grpcSuite } from '@leyyo/grpc-testing';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

grpcSuite(2, {
  server: (options) => GrpcJsServerProvider.create().grpc(options).attach(),
  client: (options) => GrpcJsClientProvider.create().client(options).attach(),
  target: (name, target, config) =>
    GrpcClient.create(name).service(SuiteService).target(target).options(config).attach(),
});

describe('the signal of a grpc-js call', () => {
  test('[grpc-t118] an aborted signal cancels at once; an ended call leaves no listener', async () => {
    // The server and the client provider of the suite above.
    const channel = provider
      .get(GrpcClientProvider)
      .open(`127.0.0.1:${String(grpcServer.address?.port)}`);
    const method = SuiteService.method.wait;
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const signal = new AbortController().signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (type: string, listener: unknown, options?: unknown): void => {
      added.push(listener);
      add(type, listener as EventListener, options as AddEventListenerOptions);
    };
    signal.removeEventListener = (type: string, listener: unknown): void => {
      removed.push(listener);
      remove(type, listener as EventListener);
    };
    const reply = await channel.unary(method, create(method.input, { ms: 0 }), {
      metadata: {},
      timeoutMs: 5_000,
      signal,
    });
    assert.equal(reply.ok, true);
    await vi.waitFor(() => {
      testMatch.same(removed, added);
    });
    assert.equal(added.length, 1);
    const startedAt = performance.now();
    const cancelled = await channel.unary(method, create(method.input, { ms: 2_000 }), {
      metadata: {},
      timeoutMs: 5_000,
      signal: AbortSignal.abort(),
    });
    assert.equal(cancelled.ok ? undefined : cancelled.failure.code, 1);
    assert.ok(performance.now() - startedAt < 1_000);
    channel.close();
  });
});

/** A grpc-js server of its own, outside the pool, serving a route the test writes. */
class RouteServer extends GrpcJsServerProvider {
  constructor() {
    super('route-test', { grpc: { port: 0, host: '127.0.0.1', drainTimeoutMs: 100 } });
  }
}

describe('a route that fails under grpc-js', () => {
  /** Serves `handle` for every method of the suite's service; returns the channel to it. */
  async function serve(
    handle: GrpcServiceRoute['handle'],
  ): Promise<{ channel: ReturnType<GrpcClientProvider['open']>; close: () => Promise<void> }> {
    const server = new RouteServer();
    server.addService({
      service: SuiteService,
      methods: SuiteService.methods,
      handle,
    });
    const address = await server.listen();
    const channel = provider.get(GrpcClientProvider).open(`127.0.0.1:${String(address.port)}`);
    return {
      channel,
      close: async () => {
        channel.close();
        await server.close();
      },
    };
  }

  /** A stream whose messages fail. */
  function failing(): GrpcOutcome {
    return {
      ok: true,
      stream: {
        failure: undefined,
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(new ServiceUnavailableError()),
        }),
      },
    };
  }

  test('[grpc-t119] a client stream whose answer fails is INTERNAL at once, not at its deadline', async () => {
    const { channel, close } = await serve(() => Promise.resolve(failing()));
    const method = SuiteService.method.sum;
    const none: AsyncIterable<never> = {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true, value: undefined }),
      }),
    };
    const startedAt = performance.now();
    const reply = await channel.clientStream(method, none, { metadata: {}, timeoutMs: 3_000 });
    assert.equal(reply.ok ? undefined : reply.failure.code, 13);
    assert.ok(performance.now() - startedAt < 1_000);
    await close();
  });

  test('[grpc-t120] a route that throws still answers a unary call, INTERNAL', async () => {
    const { channel, close } = await serve(() => Promise.reject(new ServiceUnavailableError()));
    const method = SuiteService.method.getOrder;
    const reply = await channel.unary(method, create(method.input, {}), {
      metadata: {},
      timeoutMs: 3_000,
    });
    assert.equal(reply.ok ? undefined : reply.failure.code, 13);
    await close();
  });

  test('[grpc-t121] a server stream whose messages fail is ended INTERNAL; nothing escapes', async () => {
    const { channel, close } = await serve(() => Promise.resolve(failing()));
    const method = SuiteService.method.watch;
    const stream = channel.serverStream(method, create(method.input, {}), {
      metadata: {},
      timeoutMs: 3_000,
    });
    const startedAt = performance.now();
    const messages: unknown[] = [];
    for await (const message of stream) {
      messages.push(message);
    }
    testMatch.same(messages, []);
    assert.equal(stream.failure?.code, 13);
    assert.ok(performance.now() - startedAt < 1_000);
    await close();
  });

  /**
   * Endless large requests, as fast as the call takes them; `returned` says whether the stream
   * was given back (its `return()` ran).
   */
  function endless(method: typeof SuiteService.method.sum): {
    readonly lines: AsyncIterable<Message>;
    readonly returned: () => boolean;
  } {
    let isReturned = false;
    const line = create(method.input, { sku: 'x'.repeat(64 * 1024), quantity: 1 });
    return {
      lines: {
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.resolve({ done: false, value: line }),
          return: () => {
            isReturned = true;
            return Promise.resolve({ done: true, value: undefined });
          },
        }),
      },
      returned: () => isReturned,
    };
  }

  test('[grpc-t122] a client stream the server ends first stops pumping and gives its requests back', async () => {
    const method = SuiteService.method.sum;
    // Answers at once, without reading the requests.
    const { channel, close } = await serve(() =>
      Promise.resolve({ ok: true, message: create(method.output, { sku: 'early' }) }),
    );
    const source = endless(method);
    const reply = await channel.clientStream(method, source.lines, {
      metadata: {},
      timeoutMs: 3_000,
    });
    testMatch.like(reply.ok ? reply.message : undefined, { sku: 'early' });
    await vi.waitFor(() => {
      assert.equal(source.returned(), true);
    });
    await close();
  });

  test('[grpc-t123] requests that fail cancel the call and reject it with their own error', async () => {
    const method = SuiteService.method.sum;
    const { channel, close } = await serve(() => new Promise<never>(() => undefined));
    const broken = new TypeError('the source broke');
    const lines: AsyncIterable<Message> = {
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(broken) }),
    };
    await assert.rejects(
      channel.clientStream(method, lines, { metadata: {}, timeoutMs: 3_000 }),
      (e: unknown) => {
        assert.equal(e, broken);
        return true;
      },
    );
    const bidi = channel.bidiStream(SuiteService.method.echo, lines, {
      metadata: {},
      timeoutMs: 3_000,
    });
    const read = async (): Promise<void> => {
      for await (const message of bidi) {
        assert.equal(message, undefined);
      }
    };
    await assert.rejects(read(), (e: unknown) => {
      assert.equal(e, broken);
      return true;
    });
    await close();
  });

  test('[grpc-t124] a stream opened late keeps the deadline it was given', async () => {
    const { channel, close } = await serve(() => new Promise<never>(() => undefined));
    const method = SuiteService.method.watch;
    const stream = channel.serverStream(method, create(method.input, {}), {
      metadata: {},
      timeoutMs: 400,
      deadline: Date.now() + 400,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const startedAt = performance.now();
    for await (const message of stream) {
      assert.equal(message, undefined);
    }
    assert.equal(stream.failure?.code, 4);
    assert.ok(performance.now() - startedAt < 250);
    await close();
  });
});

describe('the baggage trust of a grpc-js server', () => {
  test('[grpc-t125] GRPC_SERVER_IS_BAGGAGE_TRUSTED decides when the setup leaves it out', () => {
    provider.$testClear('grpc-server');
    try {
      const plain = GrpcJsServerProvider.create().grpc({ port: 0 }).attach();
      assert.equal(plain.isBaggageTrusted, undefined);
      config.load({ sources: [testTool.source({ GRPC_SERVER_IS_BAGGAGE_TRUSTED: 'true' })] });
      assert.equal(plain.isBaggageTrusted, true);
      provider.$testClear('grpc-server');
      const own = GrpcJsServerProvider.create().grpc({ port: 0, isBaggageTrusted: false }).attach();
      assert.equal(own.isBaggageTrusted, false);
    } finally {
      config.$testReset();
      provider.$testClear('grpc-server');
    }
  });
});

describe('the HTTP/2 server of grpc-js', () => {
  test('[grpc-t126] an error of the server after it listens (EMFILE on accept) is logged, never thrown', async () => {
    const server = new RouteServer();
    await server.listen();
    const logged: unknown[] = [];
    // The levels of a logger are getters: the provider's `error` records, the others write nothing.
    const own = (_message: string, e: unknown): void => {
      logged.push(e);
    };
    vi.spyOn(
      Logger.prototype as unknown as Record<'error', unknown>,
      'error',
      'get',
    ).mockImplementation(function (this: Logger): unknown {
      return this.name === 'leyyo.grpc.GrpcJsServerProvider' ? own : () => undefined;
    });
    try {
      // grpc-js keeps its HTTP/2 servers in a private map and drops its own 'error' listener once
      // they listen; without another listener, emitting 'error' throws (an uncaught exception).
      const servers = (
        server.native as unknown as { http2Servers: Map<NodeJS.EventEmitter, unknown> }
      ).http2Servers;
      assert.ok(servers.size > 0);
      const failure = new ServiceUnavailableError();
      for (const http2 of servers.keys()) {
        assert.doesNotThrow(() => http2.emit('error', failure));
      }
      assert.equal(logged.length, servers.size);
      assert.equal(logged[0], failure);
    } finally {
      vi.restoreAllMocks();
      await server.close();
    }
  });
});
