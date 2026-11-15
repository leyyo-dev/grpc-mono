import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import '@leyyo/app-infra';
import { health, MetricsService } from '@leyyo/app-infra';
import {
  GrpcClient,
  grpcClients,
  grpcHealth,
  grpcMetrics,
  grpcServer,
  GrpcServerHost,
  Health,
  HealthCheckResponse_ServingStatus as ServingStatus,
  type GrpcServerOptions,
  type GrpcServerProvider,
} from '@leyyo/grpc';
// The suite's controller of SuiteService joins every server this file starts.
import { SuiteService } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';
import { GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

afterEach(async () => {
  await grpcServer.close();
  grpcServer.$testReset();
  grpcClients.$testReset();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
  grpcMetrics.$testReset();
  grpcHealth.$testReset();
  health.$testReset();
  config.$testReset();
});

/** Starts the server through its host, with `@leyyo/app-infra` loaded, and gives its clients. */
async function start(
  server: (options: GrpcServerOptions) => GrpcServerProvider,
  options: GrpcServerOptions = {},
  metrics?: MetricsService,
): Promise<{ suite: GrpcClient<typeof SuiteService>; health: GrpcClient<typeof Health> }> {
  config.load({ sources: [testTool.source()] });
  // Metrics of the test's own (inf.7.1); the host's attach of the shared ones is then a no-op.
  grpcMetrics.attach(metrics ?? new MetricsService());
  server({ port: 0, host: '127.0.0.1', drainTimeoutMs: 1_000, ...options });
  ConnectClientProvider.create().client({ timeoutMs: 5_000 }).attach();
  await new GrpcServerHost().start();
  const target = `127.0.0.1:${String(grpcServer.address?.port)}`;
  return {
    suite: GrpcClient.create('suite').service(SuiteService).target(target).attach(),
    health: GrpcClient.create('health').service(Health).target(target).attach(),
  };
}

/** Every item of an async iterable. */
async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) {
    all.push(item);
  }
  return all;
}

const servers: readonly [string, (options: GrpcServerOptions) => GrpcServerProvider][] = [
  ['grpc-js', (options) => GrpcJsServerProvider.create().grpc(options).attach()],
  ['Connect', (options) => ConnectServerProvider.create().grpc(options).attach()],
];

for (const [index, [name, server]] of servers.entries()) {
  const suite = index + 1;

  describe(`[6.${String(suite)}] the ${name} server with @leyyo/app-infra`, () => {
    test(`[6.${String(suite)}.1] health answers from the readiness report of @leyyo/app-infra`, async () => {
      health.register({ name: 'database', check: () => Promise.reject(new Error('down')) });
      const clients = await start(server);
      const down = await clients.health.call('check', { service: '' });
      assert.equal(down.status, ServingStatus.NOT_SERVING);
    });

    test(`[6.${String(suite)}.2] a non-critical check that fails still serves; a shutdown does not`, async () => {
      health.register({
        name: 'cache',
        critical: false,
        check: () => Promise.reject(new Error('down')),
      });
      const clients = await start(server);
      const degraded = await clients.health.call('check', { service: '' });
      health.markShuttingDown('test');
      const leaving = await clients.health.call('check', { service: '' });
      testMatch.same(
        [degraded.status, leaving.status],
        [ServingStatus.SERVING, ServingStatus.NOT_SERVING],
      );
    });

    test(`[6.${String(suite)}.3] calls are counted by the name of their status, streams once, health not`, async () => {
      const service = new MetricsService();
      const clients = await start(server, {}, service);
      await clients.suite.call('getOrder', { orderId: 7n });
      await assert.rejects(clients.suite.call('getOrder', { orderId: 13n }));
      await collect(clients.suite.callServerStream('watch', { orderId: 7n, count: 3 }));
      await clients.health.call('check', { service: '' });
      const labels = 'grpc_service="leyyo.grpc.suite.SuiteService"';
      await vi.waitFor(async () => {
        assert.ok(
          (await service.render()).includes(
            `grpc_server_handled_total{${labels},grpc_method="Watch",grpc_code="OK"} 1`,
          ),
        );
      });
      const text = await service.render();
      assert.ok(
        text.includes(
          `grpc_server_handled_total{${labels},grpc_method="GetOrder",grpc_code="OK"} 1`,
        ),
      );
      assert.ok(
        text.includes(
          `grpc_server_handled_total{${labels},grpc_method="GetOrder",grpc_code="ALREADY_EXISTS"} 1`,
        ),
      );
      assert.ok(
        text.includes(`grpc_server_handling_seconds_count{${labels},grpc_method="GetOrder"} 2`),
      );
      assert.ok(!text.includes('grpc.health.v1'));
    });

    test(`[6.${String(suite)}.4] Watch ends with NOT_SERVING when the server closes`, async () => {
      const clients = await start(server);
      const seen: ServingStatus[] = [];
      const watching = (async () => {
        for await (const reply of clients.health.callServerStream('watch', { service: '' })) {
          seen.push(reply.status);
        }
      })();
      await vi.waitFor(() => {
        testMatch.same(seen, [ServingStatus.SERVING]);
      });
      await grpcServer.close();
      await watching;
      testMatch.same(seen, [ServingStatus.SERVING, ServingStatus.NOT_SERVING]);
    });

    test(`[6.${String(suite)}.5] health: false leaves the health service out`, async () => {
      const clients = await start(server, { health: false });
      await assert.rejects(
        clients.health.call('check', { service: '' }),
        testMatch.error({
          name: 'NotImplementedError',
        }),
      );
    });
  });
}
