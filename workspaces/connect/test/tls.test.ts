import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  GrpcClient,
  type GrpcClientProvider,
  grpcServer,
  type GrpcServerProvider,
  type GrpcTls,
} from '@leyyo/grpc';
import { grpcTestTls, SuiteService } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

const certs = grpcTestTls();

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

/** Starts a TLS server and gives a client of the suite's service with `tls`. */
async function start(
  server: (tls: GrpcTls) => GrpcServerProvider,
  client: () => GrpcClientProvider,
  serverTls: GrpcTls,
  clientTls: boolean | GrpcTls,
): Promise<GrpcClient<typeof SuiteService>> {
  server(serverTls);
  client();
  grpcServer.mount();
  const address = await grpcServer.listen();
  return GrpcClient.create('suite')
    .service(SuiteService)
    .target(`localhost:${String(address?.port)}`)
    .options({ timeoutMs: 5_000, tls: clientTls })
    .attach();
}

const pairs: readonly [string, (tls: GrpcTls) => GrpcServerProvider, () => GrpcClientProvider][] = [
  [
    'grpc-js',
    (tls) => GrpcJsServerProvider.create().grpc({ port: 0, host: '127.0.0.1', tls }).attach(),
    () => GrpcJsClientProvider.create().attach(),
  ],
  [
    'connect',
    (tls) => ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1', tls }).attach(),
    () => ConnectClientProvider.create().attach(),
  ],
];

for (const [index, [tech, server, client]] of pairs.entries()) {
  const suite = index + 1;

  describe.skipIf(certs === undefined)(`[8.${String(suite)}] TLS of ${tech}`, () => {
    test(`[8.${String(suite)}.1] a call over TLS checks the server against the given CA`, async () => {
      if (certs === undefined) return;
      const suiteClient = await start(
        server,
        client,
        { cert: certs.serverCert, key: certs.serverKey },
        { ca: certs.ca },
      );
      const order = await suiteClient.call('getOrder', { orderId: 7n });
      assert.equal(order.id, 7n);
    });

    test(`[8.${String(suite)}.2] a server it cannot trust fails the call`, async () => {
      if (certs === undefined) return;
      const suiteClient = await start(
        server,
        client,
        { cert: certs.serverCert, key: certs.serverKey },
        true,
      );
      await assert.rejects(suiteClient.call('getOrder', { orderId: 7n }));
    });

    test(`[8.${String(suite)}.3] mutual TLS: the client shows its certificate, one without it fails`, async () => {
      if (certs === undefined) return;
      const mutual: GrpcTls = {
        cert: certs.serverCert,
        key: certs.serverKey,
        ca: certs.ca,
        isClientCertRequired: true,
      };
      const withCert = await start(server, client, mutual, {
        ca: certs.ca,
        cert: certs.clientCert,
        key: certs.clientKey,
      });
      assert.equal((await withCert.call('getOrder', { orderId: 8n })).id, 8n);
      await grpcServer.close();
      await testResets.$testRun();
      provider.$testClear('grpc-server');
      provider.$testClear('grpc-client');
      const without = await start(server, client, mutual, { ca: certs.ca });
      await assert.rejects(without.call('getOrder', { orderId: 8n }));
    });
  });
}

describe('[8.3] TLS options', () => {
  test('[8.3.1] wrong options are developer errors', () => {
    assert.equal(
      testTool.codeOf(() =>
        GrpcJsServerProvider.create()
          .grpc({ tls: { ca: 'x' } })
          .attach(),
      ),
      'leyyo.grpc.invalid-tls',
    );
    assert.equal(
      testTool.codeOf(() =>
        GrpcClient.create('bad')
          .service(SuiteService)
          .options({ tls: { cert: 'only-cert' } }),
      ),
      'leyyo.grpc.invalid-tls',
    );
    assert.equal(
      testTool.codeOf(() =>
        GrpcClient.create('bad2')
          .service(SuiteService)
          .options({ tls: { isClientCertRequired: true } }),
      ),
      'leyyo.grpc.invalid-tls',
    );
  });
});
