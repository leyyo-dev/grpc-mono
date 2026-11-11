import { afterEach, describe, expect, it } from 'vitest';
import {
  callEndpointTool,
  config,
  hub,
  type HookTransport,
  provider,
  testResets,
} from '@leyyo/core';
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

/** A hub transport in memory: what was sent upstream. */
class FakeTransport implements HookTransport {
  readonly sent: { channel: string; data: object }[] = [];

  send(channel: string, data: object): Promise<void> {
    this.sent.push({ channel, data });
    return Promise.resolve();
  }

  request<R>(): Promise<R> {
    return Promise.resolve(undefined as R);
  }

  consume(): Promise<() => Promise<void>> {
    return Promise.resolve(() => Promise.resolve());
  }

  /** The endpoints sent on `channel`, as `role tech target source`. */
  endpoints(channel: string): string[] {
    return this.sent
      .filter((s) => s.channel === channel)
      .map((s) => {
        const data = s.data as Record<string, string | undefined>;
        return [data['role'], data['tech'], data['target'], data['source'] ?? '-'].join(' ');
      });
  }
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

for (const [index, [tech, server, client]] of pairs.entries()) {
  const suite = index + 1;

  describe(`[7.${String(suite)}] call endpoints of ${tech} on the hub`, () => {
    it(`[7.${String(suite)}.1] the served methods and the client's methods go up by their template when the hub starts`, async () => {
      config.load({
        sources: [
          {
            name: 'test',
            keys: () => ['LOG_SHOULD_FETCH_ON_START'],
            get: (key) => (key === 'LOG_SHOULD_FETCH_ON_START' ? 'false' : undefined),
          },
        ],
      });
      await start(server, client);
      const central = new FakeTransport();
      hub.use(central);
      expect(central.endpoints('grpc.endpoint-declared')).toEqual([]);
      await hub.start();
      const declared = central.endpoints('grpc.endpoint-declared');
      expect(declared).toEqual(
        expect.arrayContaining([
          ...['GetOrder', 'Trace', 'Wait', 'Watch', 'Sum', 'Echo'].map(
            (m) => `server ${tech} ${SERVICE}/${m} -`,
          ),
          ...['GetOrder', 'Trace', 'Wait', 'Watch', 'Sum', 'Echo', 'Missing'].map(
            (m) => `client ${tech} ${SERVICE}/${m} suite`,
          ),
        ]),
      );
      // The built-in health service is not a method of the application.
      expect(declared.filter((d) => d.includes('grpc.health.v1'))).toEqual([]);
      expect(central.sent.find((s) => s.channel === 'grpc.endpoint-declared')?.data).toMatchObject({
        area: 'grpc',
        kind: 'declared',
      });
    });

    it(`[7.${String(suite)}.2] a call is observed once on both sides, metadata only`, async () => {
      const central = new FakeTransport();
      hub.use(central);
      const suiteClient = await start(server, client);
      await suiteClient.call('getOrder', { orderId: 7n });
      await suiteClient.call('getOrder', { orderId: 8n });
      expect(central.endpoints('grpc.endpoint-observed').sort()).toEqual([
        `client ${tech} ${SERVICE}/GetOrder suite`,
        `server ${tech} ${SERVICE}/GetOrder -`,
      ]);
      for (const { data } of central.sent) {
        expect(Object.keys(data)).not.toContain('count');
        expect(Object.keys(data)).not.toContain('durationMs');
        expect(JSON.stringify(data)).not.toContain('127.0.0.1');
      }
    });

    it(`[7.${String(suite)}.3] the refresh sends again only the endpoints used since the last one`, async () => {
      const central = new FakeTransport();
      hub.use(central);
      const suiteClient = await start(server, client);
      await suiteClient.call('getOrder', { orderId: 7n });
      callEndpointTool.$testRefresh();
      await suiteClient.call('trace', {});
      central.sent.length = 0;
      callEndpointTool.$testRefresh();
      expect(central.endpoints('grpc.endpoint-observed').sort()).toEqual([
        `client ${tech} ${SERVICE}/Trace suite`,
        `server ${tech} ${SERVICE}/Trace -`,
      ]);
    });

    it(`[7.${String(suite)}.4] the remote option is the remote of the client's endpoints`, () => {
      client({ timeoutMs: 5_000 });
      GrpcClient.create('billing')
        .service(SuiteService)
        .target('billing.internal:50051')
        .options({ remote: 'billing-service' })
        .attach();
      const remotes = remotesOf('billing');
      expect(remotes.length).toBeGreaterThan(0);
      expect(new Set(remotes)).toEqual(new Set(['billing-service']));
    });

    it(`[7.${String(suite)}.5] without the option the remote is the first label of a name host`, () => {
      client({ timeoutMs: 5_000 });
      const cluster = GrpcClient.create('cluster')
        .service(SuiteService)
        .target('order-service.orders.svc.cluster.local:50051')
        .attach();
      const short = GrpcClient.create('short')
        .service(SuiteService)
        .target('order-service:50051')
        .attach();
      expect(cluster.remote).toBe('order-service');
      expect(short.remote).toBe('order-service');
      expect(new Set(remotesOf('cluster'))).toEqual(new Set(['order-service']));
      expect(new Set(remotesOf('short'))).toEqual(new Set(['order-service']));
    });

    it(`[7.${String(suite)}.6] an IP address or localhost gives no remote`, () => {
      client({ timeoutMs: 5_000 });
      const targets = ['127.0.0.1:50051', 'localhost:50051', '[::1]:50051'];
      for (const [i, target] of targets.entries()) {
        const made = GrpcClient.create(`local-${String(i)}`)
          .service(SuiteService)
          .target(target)
          .attach();
        expect(made.remote).toBeUndefined();
        expect(remotesOf(`local-${String(i)}`)).toEqual(SuiteService.methods.map(() => undefined));
      }
    });
  });
}
