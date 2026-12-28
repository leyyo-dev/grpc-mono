import {
  asl,
  BadRequestError,
  ConflictError,
  errorI18n,
  ForbiddenError,
  healthChecks,
  type HealthBackend,
  languagePolicy,
  NotImplementedError,
  provider,
  ServiceUnavailableError,
  UnauthorizedError,
} from '@leyyo/core';
import http2 from 'node:http2';
import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { create, fromBinary, toBinary, type MessageInitShape } from '@bufbuild/protobuf';
import {
  GrpcClient,
  GrpcClientCanceledError,
  GrpcClientNetworkError,
  GrpcClientProvider,
  grpcClients,
  GrpcClientTimeoutError,
  GrpcClientUpstreamError,
  grpcHealth,
  grpcServer,
  GrpcServerProvider,
  grpcStatus,
  Health,
  HealthCheckResponse_ServingStatus as ServingStatus,
  type GrpcClientConfig,
  type GrpcClientOptions,
  type GrpcServerOptions,
} from '@leyyo/grpc';
import {
  ErrorInfoSchema,
  OrderLockedError,
  OrderSchema,
  OrderStatus,
  SuiteGrpc,
  suiteTenant,
  SuiteService,
  WaitRequestSchema,
  waits,
  type LineSchema,
  type TraceReply,
} from '@leyyo/grpc/testing';

/**
 * The behaviour every gRPC provider must have, run on a real port: the server provider serves the
 * suite's controller, the client provider calls it through `GrpcClient`. A test file attaches
 * both (they may be of two libraries, to prove the wire between them):
 * `grpcSuite(1, { server: (o) => GrpcJsServerProvider.create().grpc(o).attach(), ... })`.
 */
export interface GrpcSuiteSetup {
  /** Attaches the server provider with these options. */
  server(options: GrpcServerOptions): GrpcServerProvider;
  /** Attaches the client provider with these options. */
  client(options: GrpcClientOptions): GrpcClientProvider;
  /**
   * Attaches a client of the suite's service with these options: `(name, target, config) =>
   * GrpcClient.create(name).service(SuiteService).target(target).options(config).attach()`.
   */
  target(name: string, target: string, config: GrpcClientConfig): GrpcClient<typeof SuiteService>;
}

/**
 * The lines `a`, `b`, `c` with quantities 1 to 3, one every few milliseconds.
 * @yields {MessageInitShape<typeof LineSchema>} each line.
 */
async function* lines(): AsyncIterable<MessageInitShape<typeof LineSchema>> {
  for (const [index, sku] of ['a', 'b', 'c'].entries()) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    yield { sku, quantity: index + 1 };
  }
}

/** Every item of an async iterable. */
async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) {
    all.push(item);
  }
  return all;
}

/** Runs the shared tests (`_file`, the number of the test file, is kept for the callers). */
export function grpcSuite(_file: number, setup: GrpcSuiteSetup): void {
  let client: GrpcClient<typeof SuiteService>;
  let health: GrpcClient<typeof Health>;
  let target = '';

  beforeAll(async () => {
    // Trusted: the suite's client is another service, whose baggage the server reads.
    setup.server({ port: 0, host: '127.0.0.1', drainTimeoutMs: 1_000, isBaggageTrusted: true });
    setup.client({ timeoutMs: 5_000 });
    grpcServer.mount({ controllers: [SuiteGrpc] });
    const address = await grpcServer.listen();
    target = `127.0.0.1:${String(address?.port)}`;
    // A service of the same system: it gets the context and its errors are revived.
    client = setup.target('suite', target, { audience: 'internal' });
    health = GrpcClient.create('health').service(Health).target(target).attach();
  });

  afterAll(async () => {
    grpcHealth.$testReset();
    grpcClients.$testReset();
    await grpcServer.close();
    grpcServer.$testReset();
    provider.$testClear('grpc-server');
    provider.$testClear('grpc-client');
  });

  describe(`gRPC providers`, () => {
    test(`[grpc-t37] answers with every kind of field: int64, bytes, enum, map, oneof, lists`, async () => {
      const order = await client.call('getOrder', { orderId: 7n }, { metadata: { user: 'ada' } });
      testMatch.same(
        order,
        create(OrderSchema, {
          id: 7n,
          user: 'ada',
          status: OrderStatus.OPEN,
          lines: [{ sku: 'a', quantity: 2 }],
          labels: { channel: 'web' },
          signature: new Uint8Array([1, 2, 255]),
          payment: { case: 'voucher', value: { sku: 'v', quantity: 1 } },
          total: 12.5,
          related: [1n, 2n ** 40n],
        }),
      );
    });

    test(`[grpc-t38] an error comes back as its own class, with its params`, async () => {
      const failed = client.call('getOrder', { orderId: 13n });
      await assert.rejects(failed, OrderLockedError);
      await assert.rejects(
        failed,
        testMatch.error({
          params: { orderId: 13, user: 'ada', lines: ['a', 'b'] },
        }),
      );
    });

    test(`[grpc-t39] the error travels as a standard google.rpc.ErrorInfo, other languages read it`, async () => {
      const method = SuiteService.method.getOrder;
      const reply = await provider
        .get(GrpcClientProvider)
        .open(target)
        .unary(method, create(method.input, { orderId: 13n }), { metadata: {}, timeoutMs: 5_000 });
      assert.equal(reply.ok, false);
      assert.equal(reply.failure.code, 6);
      assert.equal(reply.failure.message, 'Order 13 is locked');
      const [detail] = reply.failure.details;
      assert.equal(detail?.type, 'google.rpc.ErrorInfo');
      const info = fromBinary(ErrorInfoSchema, detail.value);
      testMatch.like(info, {
        reason: 'OrderLockedError',
        domain: 'leyyo',
        metadata: { orderId: '13', user: 'ada', lines: '["a","b"]' },
      });
      testMatch.same(info.metadata['$json']?.split(','), testMatch.someOf(['orderId', 'lines']));
    });

    test(`[grpc-t40] the handler runs with the caller's correlation id, metadata and deadline`, async () => {
      const reply = await asl.run(
        'test',
        () => client.call('trace', {}, { metadata: { user: 'ada' } }),
        { correlationId: 'corr-1' },
      );
      assert.equal(reply.correlationId, 'corr-1');
      assert.equal(reply.method, '/leyyo.grpc.suite.SuiteService/Trace');
      assert.equal(reply.metadata['user'], 'ada');
      assert.equal(reply.hasDeadline, true);
    });

    test(`[grpc-t189] the handler's call deadline is the caller's, its gRPC deadline or a shorter request-timeout`, async () => {
      const left = async (metadata: Record<string, string>): Promise<number> => {
        const reply = await client.call('trace', {}, { metadata, timeoutMs: 5_000 });
        return Number(reply.metadata['suite-deadline-ms']);
      };
      const own = await left({});
      assert.ok(own > 0 && own <= 5_000, String(own));
      const shorter = await left({ 'request-timeout': '0.5' });
      assert.ok(shorter > 0 && shorter <= 500, String(shorter));
    });

    test(`[grpc-t41] a method without a handler is UNIMPLEMENTED`, async () => {
      await assert.rejects(client.call('missing', { ms: 1 }), NotImplementedError);
    });

    test(`[grpc-t42] a passed deadline fails the call and aborts the handler's signal`, async () => {
      const before = waits.length;
      await assert.rejects(
        client.call('wait', create(WaitRequestSchema, { ms: 2_000 }), { timeoutMs: 100 }),
        GrpcClientTimeoutError,
      );
      await vi.waitFor(() => {
        testMatch.same(waits.slice(before), [true]);
      });
    });

    test(`[grpc-t43] the caller's signal cancels the call`, async () => {
      const controller = new AbortController();
      const call = client.call('wait', { ms: 2_000 }, { signal: controller.signal });
      setTimeout(() => {
        controller.abort();
      }, 50);
      await assert.rejects(call, GrpcClientCanceledError);
    });

    test(`[grpc-t44] a server that cannot be reached is a network error`, async () => {
      const dead = setup.target('dead', '127.0.0.1:1', {});
      await assert.rejects(dead.call('trace', {}), GrpcClientNetworkError);
    });

    test(`[grpc-t45] a server stream gives its messages as the handler yields them`, async () => {
      const orders = await collect(client.callServerStream('watch', { orderId: 7n, count: 3 }));
      testMatch.same(
        orders.map((o) => [o.id, o.user]),
        [
          [7n, 'server-stream:0'],
          [7n, 'server-stream:1'],
          [7n, 'server-stream:2'],
        ],
      );
    });

    test(`[grpc-t46] an error of a server stream comes after its messages, as its own class`, async () => {
      const users: string[] = [];
      const reading = (async () => {
        for await (const order of client.callServerStream('watch', { orderId: 13n, count: 5 })) {
          users.push(order.user);
        }
      })();
      await assert.rejects(reading, OrderLockedError);
      testMatch.same(users, ['server-stream:0', 'server-stream:1']);
    });

    test(`[grpc-t47] a client stream sends its messages as they come and gets one answer`, async () => {
      const sum = await client.callClientStream('sum', lines());
      testMatch.same([sum.sku, sum.quantity], ['a,b,c', 6]);
    });

    test(`[grpc-t48] a bidi stream sends and reads at the same time`, async () => {
      const echoed = await collect(client.callBidiStream('echo', lines()));
      testMatch.same(
        echoed.map((l) => [l.sku, l.quantity]),
        [
          ['A:bidi', 1],
          ['B:bidi', 2],
          ['C:bidi', 3],
        ],
      );
    });

    test(`[grpc-t49] leaving a server stream early cancels it; the handler's signal aborts`, async () => {
      const before = waits.length;
      const users: string[] = [];
      for await (const order of client.callServerStream('watch', { orderId: 1n, count: 0 })) {
        users.push(order.user);
        if (users.length === 2) {
          break;
        }
      }
      assert.equal(users.length, 2);
      await vi.waitFor(() => {
        testMatch.same(waits.slice(before), [true]);
      });
    });

    test(`[grpc-t50] the call fields of the context say the service, the method and the type`, async () => {
      const reply = await client.call('trace', {});
      testMatch.same(
        [reply.callService, reply.callMethod, reply.callType, reply.metadata['suite-source']],
        ['leyyo.grpc.suite.SuiteService', 'Trace', 'unary', 'leyyo.grpc.suite.SuiteService/Trace'],
      );
    });

    test(`[grpc-t51] middleware reads the metadata and the address as CALL_REQUEST`, async () => {
      const reply = await client.call('trace', {}, { metadata: { user: 'ada' } });
      assert.equal(reply.metadata['suite-request-user'], 'ada');
      // A plain address without its port.
      assert.match(
        reply.metadata['suite-request-ip'] ?? '',
        /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)?$/,
      );
    });

    test(`[grpc-t154] the peer is the connection's address; a client's X-Forwarded-For never changes it`, async () => {
      const reply = await client.call(
        'trace',
        {},
        { metadata: { 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.7' } },
      );
      const peer = reply.metadata['suite-request-peer'] ?? '';
      assert.match(peer, /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/);
      assert.equal(reply.metadata['suite-request-ip'], peer);
    });

    test(`[grpc-t52] an error answers in the language the middleware set for the call`, async () => {
      const translations: Readonly<Record<string, Readonly<Record<string, string>>>> = {
        tr: { OrderLockedError: 'Sipariş {{orderId}} kilitli' },
      };
      errorI18n.use({ text: (key, locale) => translations[locale]?.[key] });
      try {
        const failed: unknown = await client
          .call('getOrder', { orderId: 13n }, { metadata: { 'accept-language': 'tr' } })
          .catch((e: unknown) => e);
        assert.ok(failed instanceof OrderLockedError);
        assert.equal(failed.message, 'Sipariş 13 kilitli');
      } finally {
        errorI18n.$testReset();
      }
    });

    test(`[grpc-t53] the google.rpc.LocalizedMessage names the locale the language policy accepted`, async () => {
      const translations: Readonly<Record<string, Readonly<Record<string, string>>>> = {
        pt: { OrderLockedError: 'Pedido {{orderId}} bloqueado' },
      };
      // The fallback of a locale to its base is the source's own.
      errorI18n.use({
        text: (key, locale) => translations[new Intl.Locale(locale).language]?.[key],
      });
      const method = SuiteService.method.getOrder;
      const localeOf = async (): Promise<string | undefined> => {
        const reply = await provider
          .get(GrpcClientProvider)
          .open(target)
          .unary(method, create(method.input, { orderId: 13n }), {
            metadata: { 'accept-language': 'pt-br' },
            timeoutMs: 5_000,
          });
        assert.equal(reply.ok, false);
        return grpcStatus.localeOf(reply.failure);
      };
      try {
        // The default policy of leyyo/core keeps the language only.
        assert.equal(await localeOf(), 'pt');
        // A locale package's policy (@leyyo/i18n-locale) keeps the region.
        languagePolicy.use({
          accept: (tag) => new Intl.Locale(tag).toString(),
          negotiate: (header) => new Intl.Locale(header).toString(),
          languageOf: (tag) => new Intl.Locale(tag).language,
        });
        assert.equal(await localeOf(), 'pt-BR');
      } finally {
        errorI18n.$testReset();
        languagePolicy.$testReset();
      }
    });

    test(`[grpc-t54] the propagated context fields reach the handler, in the baggage metadata`, async () => {
      const reply = await asl.run('test', () => {
        suiteTenant.set('tenantId', 't-8');
        return client.call('trace', {});
      });
      assert.equal(reply.metadata['baggage'], 'leyyo.grpc.suite.Tenant.tenantId=%22t-8%22');
      assert.equal(reply.metadata['suite-tenant'], 't-8');
    });

    test(`[grpc-t55] a client or bidi stream whose source throws fails with that error, as it is`, async () => {
      const thrown = new OrderLockedError({ orderId: 21, user: 'ada', lines: [] });
      async function* broken(): AsyncIterable<MessageInitShape<typeof LineSchema>> {
        yield* lines();
        throw thrown;
      }
      await assert.rejects(client.callClientStream('sum', broken()), (e: unknown) => {
        assert.equal(e, thrown);
        return true;
      });
      const echoed: unknown[] = [];
      const failed = await (async () => {
        for await (const line of client.callBidiStream('echo', broken())) {
          echoed.push(line);
        }
      })().catch((e: unknown) => e);
      assert.equal(failed, thrown);
    });

    test(`[grpc-t140] a client stream the server fails while its requests still come fails with the server's error`, async () => {
      let isReturned = false;
      async function* stalled(): AsyncIterable<MessageInitShape<typeof LineSchema>> {
        try {
          for (const [index, sku] of ['a', 'b', 'c'].entries()) {
            await new Promise((resolve) => setTimeout(resolve, index === 0 ? 0 : 300));
            yield { sku, quantity: 1 };
          }
        } finally {
          isReturned = true;
        }
      }
      const call = client.callClientStream('sum', stalled(), { metadata: { 'suite-lock': '1' } });
      await assert.rejects(call, (e: unknown) => {
        assert.ok(e instanceof OrderLockedError);
        testMatch.like(e.params, { orderId: 34 });
        return true;
      });
      // The source is given back once the call ended (its finally runs).
      await vi.waitFor(() => {
        assert.ok(isReturned);
      });
    });

    test(`[grpc-t56] a server stream whose handler fails while the client leaves ends quietly; the server goes on`, async () => {
      const before = waits.length;
      const users: string[] = [];
      for await (const order of client.callServerStream('watch', { orderId: 66n, count: 0 })) {
        users.push(order.user);
        if (users.length === 2) {
          break;
        }
      }
      assert.equal(users.length, 2);
      await vi.waitFor(() => {
        testMatch.same(waits.slice(before), [true]);
      });
      // The clean-up's error is past; an unhandled one would have failed the run by now.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const order = await client.call('getOrder', { orderId: 7n });
      assert.equal(order.id, 7n);
    });

    test(`[grpc-t57] the baggage of a call is read only when its transport trusts the caller`, async () => {
      const route = grpcServer.routes.find((r) => r.service.typeName === SuiteService.typeName);
      const method = SuiteService.method.trace;
      const tenantOf = async (isBaggageTrusted: boolean | undefined): Promise<string> => {
        const outcome = await route?.handle(method, {
          message: create(method.input, {}),
          metadata: { baggage: 'leyyo.grpc.suite.Tenant.tenantId=%22t-x%22' },
          signal: new AbortController().signal,
          ...(isBaggageTrusted === undefined ? {} : { isBaggageTrusted }),
        });
        if (outcome === undefined || !outcome.ok || !('message' in outcome)) {
          return 'failed';
        }
        return (outcome.message as TraceReply).metadata['suite-tenant'] ?? 'none';
      };
      // The server of the suite trusts its callers; a transport that does not (gRPC-Web on a
      // public HTTP server) says so for its calls.
      assert.equal(await tenantOf(undefined), 't-x');
      assert.equal(await tenantOf(false), '');
    });

    test(`[grpc-t58] a call that set a language names it in the content-language response header`, async () => {
      const route = grpcServer.routes.find((r) => r.service.typeName === SuiteService.typeName);
      const method = SuiteService.method.getOrder;
      const metadataOf = async (
        metadata: Readonly<Record<string, string>>,
      ): Promise<Readonly<Record<string, string>> | undefined> => {
        const outcome = await route?.handle(method, {
          message: create(method.input, { orderId: 7n }),
          metadata,
          signal: new AbortController().signal,
        });
        assert.ok(outcome?.ok === true);
        return outcome.metadata;
      };
      testMatch.same(await metadataOf({ 'accept-language': 'tr' }), { 'content-language': 'tr' });
      // Nothing asked: the call has no language of its own, its answer names none.
      assert.equal(await metadataOf({}), undefined);
      // On the wire, before the message.
      testMatch.same(await rawHeaderOf(target, 'tr'), 'tr');
      assert.equal(await rawHeaderOf(target, undefined), undefined);
    });

    test(`[grpc-t59] a stream iterated late keeps the deadline of the call, not one from its opening`, async () => {
      const stream = client.callServerStream(
        'watch',
        { orderId: 1n, count: 0 },
        { timeoutMs: 400 },
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const startedAt = performance.now();
      const read = async (): Promise<void> => {
        for await (const order of stream) {
          assert.equal(order.id, 1n);
        }
      };
      await assert.rejects(read(), GrpcClientTimeoutError);
      // About 100 ms left of the 400 when the iteration starts; never a fresh 400.
      assert.ok(performance.now() - startedAt < 250);
    });

    test(`[grpc-t60] a second listen gets the address of the first; the provider never binds twice`, async () => {
      const server = provider.find(GrpcServerProvider);
      assert.ok(server !== undefined);
      const listened = vi.spyOn(server, 'listen');
      try {
        const [first, second] = await Promise.all([grpcServer.listen(), grpcServer.listen()]);
        assert.equal(listened.mock.calls.length, 0);
        assert.equal(first?.port, Number(target.split(':')[1]));
        assert.equal(second, first);
        assert.equal((await client.call('getOrder', { orderId: 7n })).id, 7n);
      } finally {
        listened.mockRestore();
      }
    });

    test(`[grpc-t164] an external client sends none of the context; the handler sees only its metadata`, async () => {
      const external = setup.target('suite-external', target, { audience: 'external' });
      const reply = await asl.run(
        'test',
        () => {
          suiteTenant.set('tenantId', 't-8');
          return external.call('trace', {}, { metadata: { user: 'ada' } });
        },
        { correlationId: 'corr-ext' },
      );
      assert.notEqual(reply.correlationId, 'corr-ext');
      assert.equal(reply.metadata['baggage'], undefined);
      assert.equal(reply.metadata['suite-tenant'], '');
      assert.equal(reply.metadata['user'], 'ada');
    });

    test(`[grpc-t165] a refusal of the remote is a 502 to an external client, passed on by an internal one`, async () => {
      const external = setup.target('suite-refused', target, { audience: 'external' });
      for (const orderId of [401n, 403n]) {
        const refused = await external.call('getOrder', { orderId }).then(
          () => undefined,
          (e: unknown) => e,
        );
        assert.ok(refused instanceof GrpcClientUpstreamError, String(orderId));
        assert.equal(refused.params['status'], Number(orderId));
      }
      await assert.rejects(client.call('getOrder', { orderId: 401n }), UnauthorizedError);
      await assert.rejects(client.call('getOrder', { orderId: 403n }), ForbiddenError);
      // An external client gets the class of the status, never the remote's own class.
      const locked = await external.call('getOrder', { orderId: 13n }).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(locked instanceof ConflictError);
      assert.ok(!(locked instanceof OrderLockedError));
      assert.equal(locked.params['orderId'], undefined);
    });

    test(`[grpc-t166] a metadata value gRPC cannot carry is a bad request on every library, never sent`, async () => {
      for (const value of ['a\r\nx-admin: 1', 'café', '\u0001']) {
        const failed = await client
          .call('getOrder', { orderId: 7n }, { metadata: { user: value } })
          .then(
            () => undefined,
            (e: unknown) => e,
          );
        assert.ok(failed instanceof BadRequestError, JSON.stringify(value));
        assert.equal(failed.params['key'], 'user');
        assert.equal(JSON.stringify(failed.params).includes(value), false);
      }
      // The channel still works for the next call.
      assert.equal((await client.call('getOrder', { orderId: 7n })).id, 7n);
    });
  });
  describe(`the health protocol, grpc.health.v1`, () => {
    /**
     * Plugs into `healthChecks` of the core a health package whose readiness report says `status`,
     * or fails, in place of the one the application plugs in.
     */
    const report = (status: string | ServiceUnavailableError): void => {
      const backend: HealthBackend = {
        register: () => undefined,
        check: () =>
          typeof status === 'string' ? Promise.resolve({ status }) : Promise.reject(status),
      };
      healthChecks.$testReset();
      healthChecks.use(backend);
    };

    afterEach(() => {
      grpcHealth.$testReset();
      healthChecks.$testReset();
    });

    test(`[grpc-t61] the whole server, "", is SERVING while it runs`, async () => {
      const reply = await health.call('check', { service: '' });
      assert.equal(reply.status, ServingStatus.SERVING);
    });

    test(`[grpc-t62] a mounted service is SERVING, the health service too`, async () => {
      const suite = await health.call('check', { service: 'leyyo.grpc.suite.SuiteService' });
      const own = await health.call('check', { service: 'grpc.health.v1.Health' });
      testMatch.same([suite.status, own.status], [ServingStatus.SERVING, ServingStatus.SERVING]);
    });

    test(`[grpc-t63] a service the server does not serve is NOT_FOUND`, async () => {
      const method = Health.method.check;
      const reply = await provider
        .get(GrpcClientProvider)
        .open(target)
        .unary(method, create(method.input, { service: 'nope.v1.Missing' }), {
          metadata: {},
          timeoutMs: 5_000,
        });
      assert.equal(reply.ok, false);
      assert.equal(reply.failure.code, 5);
    });

    test(`[grpc-t64] the readiness report decides: UP and DEGRADED serve, DOWN and a failed report do not`, async () => {
      const statuses: ServingStatus[] = [];
      for (const status of ['UP', 'DEGRADED', 'DOWN', new ServiceUnavailableError()]) {
        report(status);
        statuses.push((await health.call('check', { service: '' })).status);
      }
      testMatch.same(statuses, [
        ServingStatus.SERVING,
        ServingStatus.SERVING,
        ServingStatus.NOT_SERVING,
        ServingStatus.NOT_SERVING,
      ]);
    });

    test(`[grpc-t65] Watch answers the status now, then each change, on the open stream`, async () => {
      grpcHealth.$testReset(10);
      report('UP');
      const seen: ServingStatus[] = [];
      for await (const reply of health.callServerStream('watch', { service: '' })) {
        seen.push(reply.status);
        if (seen.length === 1) {
          report('DOWN');
        } else {
          break;
        }
      }
      testMatch.same(seen, [ServingStatus.SERVING, ServingStatus.NOT_SERVING]);
    });

    test(`[grpc-t66] Watch of an unknown service answers SERVICE_UNKNOWN`, async () => {
      for await (const reply of health.callServerStream('watch', { service: 'nope.v1.Missing' })) {
        assert.equal(reply.status, ServingStatus.SERVICE_UNKNOWN);
        break;
      }
    });
  });
}

/**
 * The `content-language` response header of a plain `getOrder` call over HTTP/2, written by
 * hand, as any gRPC client of another language reads it.
 */
function rawHeaderOf(target: string, language: string | undefined): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const session = http2.connect(`http://${target}`);
    session.on('error', reject);
    const method = SuiteService.method.getOrder;
    const bytes = toBinary(method.input, create(method.input, { orderId: 7n }));
    const frame = new Uint8Array(5 + bytes.length);
    new DataView(frame.buffer).setUint32(1, bytes.length);
    frame.set(bytes, 5);
    const stream = session.request({
      ':method': 'POST',
      ':path': `/${SuiteService.typeName}/${method.name}`,
      'content-type': 'application/grpc',
      te: 'trailers',
      ...(language === undefined ? {} : { 'accept-language': language }),
    });
    let header: string | undefined;
    stream.on('response', (headers) => {
      const value: unknown = headers['content-language'];
      header = typeof value === 'string' ? value : undefined;
    });
    stream.on('error', reject);
    stream.resume();
    stream.on('close', () => {
      session.close();
      resolve(header);
    });
    stream.end(frame);
  });
}
