import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, provider, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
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
  config.$testReset();
  // Unplugs the recorder of the core contracts (healthChecks, metricFactory, drainNeeds).
  await testResets.$testRun();
});

/**
 * Starts the server through its host and gives its clients. A test plugs the recorder of the core
 * contracts first (`testTool.infra()`), where the application plugs `@leyyo/app-infra`.
 */
async function start(
  server: (options: GrpcServerOptions) => GrpcServerProvider,
  options: GrpcServerOptions = {},
): Promise<{ suite: GrpcClient<typeof SuiteService>; health: GrpcClient<typeof Health> }> {
  config.load({ sources: [testTool.source()] });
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

  describe(`[6.${String(suite)}] the ${name} server with an infra package plugged into the core`, () => {
    test(`[6.${String(suite)}.1] health answers from the readiness report of healthChecks`, async () => {
      const infra = testTool.infra();
      infra.status = 'DOWN';
      const clients = await start(server);
      const down = await clients.health.call('check', { service: '' });
      assert.equal(down.status, ServingStatus.NOT_SERVING);
    });

    test(`[6.${String(suite)}.2] a DEGRADED report still serves; a DOWN one (a shutdown) does not`, async () => {
      const infra = testTool.infra();
      infra.status = 'DEGRADED';
      const clients = await start(server);
      const degraded = await clients.health.call('check', { service: '' });
      infra.status = 'DOWN';
      const leaving = await clients.health.call('check', { service: '' });
      testMatch.same(
        [degraded.status, leaving.status],
        [ServingStatus.SERVING, ServingStatus.NOT_SERVING],
      );
    });

    test(`[6.${String(suite)}.3] calls are counted by the name of their status, streams once, health not`, async () => {
      const infra = testTool.infra();
      const clients = await start(server);
      await clients.suite.call('getOrder', { orderId: 7n });
      await assert.rejects(clients.suite.call('getOrder', { orderId: 13n }));
      await collect(clients.suite.callServerStream('watch', { orderId: 7n, count: 3 }));
      await clients.health.call('check', { service: '' });
      const service = 'leyyo.grpc.suite.SuiteService';
      /** The labels of every measurement of a metric. */
      const labelsOf = (name: string): Record<string, string>[] =>
        (infra.metrics.get(name)?.calls ?? []).map((c) => ({ ...c.labels }));
      await vi.waitFor(() => {
        assert.ok(
          labelsOf('grpc_server_handled_total').some(
            (i) => i['grpc_method'] === 'Watch' && i['grpc_code'] === 'OK',
          ),
        );
      });
      testMatch.same(labelsOf('grpc_server_handled_total'), [
        { grpc_service: service, grpc_method: 'GetOrder', grpc_code: 'OK' },
        { grpc_service: service, grpc_method: 'GetOrder', grpc_code: 'ALREADY_EXISTS' },
        { grpc_service: service, grpc_method: 'Watch', grpc_code: 'OK' },
      ]);
      testMatch.same(labelsOf('grpc_server_handling_seconds'), [
        { grpc_service: service, grpc_method: 'GetOrder' },
        { grpc_service: service, grpc_method: 'GetOrder' },
        { grpc_service: service, grpc_method: 'Watch' },
      ]);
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
