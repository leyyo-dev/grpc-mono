import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { callEndpointTool, config, hub, logger, provider, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { MemoryHub } from '@leyyo/common-testing';
import {
  GrpcClient,
  type GrpcClientOptions,
  type GrpcClientProvider,
  grpcServer,
  type GrpcServerOptions,
  type GrpcServerProvider,
} from '@leyyo/grpc';
// The suite's controller of SuiteService joins every server this file starts.
import { SuiteService } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

/** The endpoints `central` was sent on `channel`, as `role tech target source`. */
function endpointsOf(central: MemoryHub, channel: string): string[] {
  return central.sent
    .filter((s) => s.channel === channel)
    .map((s) => {
      const data = s.data as Record<string, string | undefined>;
      return [data['role'], data['tech'], data['target'], data['source'] ?? '-'].join(' ');
    });
}

afterEach(async () => {
  await hub.stop();
  await testResets.$testRun();
  callEndpointTool.$testReset();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
  config.$testReset();
});

/** Starts the server and gives a client of the suite's service. */
async function start(
  server: (options: GrpcServerOptions) => GrpcServerProvider,
  client: (options: GrpcClientOptions) => GrpcClientProvider,
): Promise<GrpcClient<typeof SuiteService>> {
  server({ port: 0, host: '127.0.0.1', drainTimeoutMs: 1_000 });
  client({ timeoutMs: 5_000 });
  grpcServer.mount();
  const address = await grpcServer.listen();
  return GrpcClient.create('suite')
    .service(SuiteService)
    .target(`127.0.0.1:${String(address?.port)}`)
    .attach();
}

const SERVICE = 'leyyo.grpc.suite.SuiteService';

/** `remote` of every declared client endpoint of the client `source`. */
function remotesOf(source: string): (string | undefined)[] {
  return callEndpointTool.declared.filter((d) => d.source === source).map((d) => d.remote);
}

const pairs: readonly [
  string,
  (options: GrpcServerOptions) => GrpcServerProvider,
  (options: GrpcClientOptions) => GrpcClientProvider,
][] = [
  [
    'grpc-js',
    (options) => GrpcJsServerProvider.create().grpc(options).attach(),
    (options) => GrpcJsClientProvider.create().client(options).attach(),
  ],
  [
    'connect',
    (options) => ConnectServerProvider.create().grpc(options).attach(),
    (options) => ConnectClientProvider.create().client(options).attach(),
  ],
];

for (const [tech, server, client] of pairs) {
  describe(`call endpoints of ${tech} on the hub`, () => {
    test(`[grpc-t99] the served methods and the client's methods go up by their template when they are mounted and attached`, async () => {
      config.load({
        sources: [testTool.source({ LOG_SHOULD_FETCH_ON_START: 'false' })],
      });
      const central = MemoryHub.create();
      hub.use(central.transport());
      testMatch.same(endpointsOf(central, 'grpc.endpoint-declared'), []);
      await start(server, client);
      const declared = endpointsOf(central, 'grpc.endpoint-declared');
      testMatch.same(
        declared,
        testMatch.someOf([
          ...['GetOrder', 'Trace', 'Wait', 'Watch', 'Sum', 'Echo'].map(
            (m) => `server ${tech} ${SERVICE}/${m} -`,
          ),
          ...['GetOrder', 'Trace', 'Wait', 'Watch', 'Sum', 'Echo', 'Missing'].map(
            (m) => `client ${tech} ${SERVICE}/${m} suite`,
          ),
        ]),
      );
      // The built-in health service is not a method of the application.
      testMatch.same(
        declared.filter((d) => d.includes('grpc.health.v1')),
        [],
      );
      testMatch.like(central.sent.find((s) => s.channel === 'grpc.endpoint-declared')?.data, {
        area: 'grpc',
        kind: 'declared',
      });
    });

    test(`[grpc-t100] a call is observed once on both sides, metadata only`, async () => {
      const central = MemoryHub.create();
      hub.use(central.transport());
      const suiteClient = await start(server, client);
      await suiteClient.call('getOrder', { orderId: 7n });
      await suiteClient.call('getOrder', { orderId: 8n });
      testMatch.same(endpointsOf(central, 'grpc.endpoint-observed').sort(), [
        `client ${tech} ${SERVICE}/GetOrder suite`,
        `server ${tech} ${SERVICE}/GetOrder -`,
      ]);
      for (const { data } of central.sent) {
        assert.ok(!Object.keys(data as object).includes('count'));
        assert.ok(!Object.keys(data as object).includes('durationMs'));
        assert.ok(!JSON.stringify(data).includes('127.0.0.1'));
      }
    });

    test(`[grpc-t101] the refresh sends again only the endpoints used since the last one`, async () => {
      const central = MemoryHub.create();
      hub.use(central.transport());
      const suiteClient = await start(server, client);
      await suiteClient.call('getOrder', { orderId: 7n });
      callEndpointTool.$testRefresh();
      await suiteClient.call('trace', {});
      central.sent.length = 0;
      callEndpointTool.$testRefresh();
      testMatch.same(endpointsOf(central, 'grpc.endpoint-observed').sort(), [
        `client ${tech} ${SERVICE}/Trace suite`,
        `server ${tech} ${SERVICE}/Trace -`,
      ]);
    });

    test(`[grpc-t102] the remote option is the remote of the client's endpoints`, () => {
      // The endpoints are kept only while the hub has a transport for them.
      hub.use(MemoryHub.create().transport());
      client({ timeoutMs: 5_000 });
      GrpcClient.create('billing')
        .service(SuiteService)
        .target('billing.internal:50052')
        .options({ remote: 'billing-service', tls: true })
        .attach();
      const remotes = remotesOf('billing');
      assert.ok(remotes.length > 0);
      testMatch.same(new Set(remotes), new Set(['billing-service']));
    });

    test(`[grpc-t103] without the option the remote is the first label of a name host`, () => {
      // The endpoints are kept only while the hub has a transport for them.
      hub.use(MemoryHub.create().transport());
      client({ timeoutMs: 5_000 });
      const cluster = GrpcClient.create('cluster')
        .service(SuiteService)
        .target('order-service.orders.svc.cluster.local:50052')
        .options({ tls: true })
        .attach();
      const short = GrpcClient.create('short')
        .service(SuiteService)
        .target('order-service:50052')
        .options({ tls: true })
        .attach();
      assert.equal(cluster.remote, 'order-service');
      assert.equal(short.remote, 'order-service');
      testMatch.same(new Set(remotesOf('cluster')), new Set(['order-service']));
      testMatch.same(new Set(remotesOf('short')), new Set(['order-service']));
    });

    test(`[grpc-t104] an IP address or localhost gives no remote`, () => {
      // The endpoints are kept only while the hub has a transport for them.
      hub.use(MemoryHub.create().transport());
      client({ timeoutMs: 5_000 });
      const targets = ['127.0.0.1:50052', 'localhost:50052', '[::1]:50052'];
      for (const [i, target] of targets.entries()) {
        const made = GrpcClient.create(`local-${String(i)}`)
          .service(SuiteService)
          .target(target)
          .attach();
        assert.equal(made.remote, undefined);
        testMatch.same(
          remotesOf(`local-${String(i)}`),
          SuiteService.methods.map(() => undefined),
        );
      }
    });

    test(`[grpc-t200] a hub attached after the mount and the clients learns both sides from the server and the pool, with no warning of early endpoints`, async () => {
      const lines = logger.$testCapture();
      const suiteClient = await start(server, client);
      testMatch.same(callEndpointTool.declared, []);
      const central = MemoryHub.create();
      hub.use(central.transport());
      const declared = endpointsOf(central, 'grpc.endpoint-declared');
      testMatch.same(
        [...declared].sort(),
        [
          ...['GetOrder', 'Trace', 'Wait', 'Watch', 'Sum', 'Echo'].map(
            (m) => `server ${tech} ${SERVICE}/${m} -`,
          ),
          ...SuiteService.methods.map((m) => `client ${tech} ${SERVICE}/${m.name} suite`),
        ].sort(),
      );
      testMatch.same(
        lines.filter((l) => l.error?.code === 'leyyo.core.hub.endpoints.early'),
        [],
      );
      // Declared before the hub, observed at the first call after it.
      await suiteClient.call('getOrder', { orderId: 7n });
      testMatch.same(endpointsOf(central, 'grpc.endpoint-observed').sort(), [
        `client ${tech} ${SERVICE}/GetOrder suite`,
        `server ${tech} ${SERVICE}/GetOrder -`,
      ]);
    });

    test(`[grpc-t201] the server and the pool are read once: a client attached after the hub is declared at its attach, not read again`, async () => {
      await start(server, client);
      const central = MemoryHub.create();
      hub.use(central.transport());
      const before = endpointsOf(central, 'grpc.endpoint-declared').length;
      GrpcClient.create('billing')
        .service(SuiteService)
        .target('billing.internal:50052')
        .options({ remote: 'billing-service', tls: true })
        .attach();
      const declared = endpointsOf(central, 'grpc.endpoint-declared').slice(before);
      testMatch.same(
        declared,
        SuiteService.methods.map((m) => `client ${tech} ${SERVICE}/${m.name} billing`),
      );
      testMatch.same(new Set(remotesOf('billing')), new Set(['billing-service']));
    });

    test(`[grpc-t202] without a transport of the hub nothing is kept, also when the hub starts and calls are made`, async () => {
      const lines = logger.$testCapture();
      const suiteClient = await start(server, client);
      await hub.start();
      await suiteClient.call('getOrder', { orderId: 7n });
      testMatch.same(callEndpointTool.declared, []);
      testMatch.same(
        lines.filter((l) => l.error?.code === 'leyyo.core.hub.endpoints.early'),
        [],
      );
    });
  });
}
