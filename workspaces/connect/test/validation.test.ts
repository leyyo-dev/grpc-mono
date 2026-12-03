import { afterEach, describe, test } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { strict as assert } from 'node:assert';
import { BadRequestError, provider, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  GrpcClient,
  type GrpcClientProvider,
  GrpcController,
  GrpcMethod,
  grpcServer,
  grpcValidation,
  type GrpcServerProvider,
} from '@leyyo/grpc';
import { CheckedService, SuiteService } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

@GrpcController(CheckedService)
class CheckedGrpc {
  @GrpcMethod('place')
  place(input: { sku: string }): { sku: string } {
    return { sku: input.sku };
  }
}

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

const pairs: readonly [string, () => GrpcServerProvider, () => GrpcClientProvider][] = [
  [
    'grpc-js',
    () => GrpcJsServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach(),
    () => GrpcJsClientProvider.create().attach(),
  ],
  [
    'connect',
    () => ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach(),
    () => ConnectClientProvider.create().attach(),
  ],
];

for (const [tech, server, client] of pairs) {
  describe(`protovalidate rules of ${tech}`, () => {
    test(`[grpc-t117] a request that keeps the rules is served; one that breaks them is INVALID_ARGUMENT`, async () => {
      server();
      client();
      grpcServer.mount({ controllers: [CheckedGrpc] });
      const address = await grpcServer.listen();
      const checked = GrpcClient.create('checked')
        .service(CheckedService)
        .target(`127.0.0.1:${String(address?.port)}`)
        // A service of the same system: its MessageInvalidError is revived.
        .options({ timeoutMs: 5_000, audience: 'internal' })
        .attach();
      const ok = await checked.call('place', { sku: 'abc', quantity: 2, email: 'a@b.co' });
      assert.equal(ok.sku, 'abc');
      const failed = await testTool.rejectionOf(
        checked.call('place', { sku: 'x', quantity: 0, email: 'not-an-email' }),
      );
      assert.ok(failed instanceof BadRequestError);
      const params = failed.params;
      assert.equal(failed.name, 'MessageInvalidError');
      testMatch.same(params['violations'], [
        { field: 'sku', rule: 'string.min_len' },
        { field: 'quantity', rule: 'int32.gt_lte' },
        { field: 'email', rule: 'string.email' },
      ]);
      // The values never leave the server.
      assert.ok(!JSON.stringify(params).includes('not-an-email'));
    });
  });
}

describe('a message without rules', () => {
  test('[grpc-t176] always passes, whatever its values', async () => {
    const input = SuiteService.method.getOrder.input;
    await grpcValidation.check(input, create(input, {}));
    await grpcValidation.check(input, create(input, { orderId: -1n }));
    // The same check refuses a message with rules.
    const checked = CheckedService.method.place.input;
    await assert.rejects(
      grpcValidation.check(checked, create(checked, { sku: 'x' })),
      BadRequestError,
    );
  });
});
