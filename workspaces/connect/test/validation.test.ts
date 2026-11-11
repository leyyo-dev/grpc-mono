import { afterEach, describe, expect, it } from 'vitest';
import { BadRequestError, provider, testResets } from '@leyyo/core';
import {
  GrpcClient,
  type GrpcClientProvider,
  GrpcController,
  GrpcMethod,
  grpcServer,
  type GrpcServerProvider,
} from '@leyyo/grpc';
import { CheckedService } from '@leyyo/grpc/testing';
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

for (const [index, [tech, server, client]] of pairs.entries()) {
  const suite = index + 1;

  describe(`[11.${String(suite)}] protovalidate rules of ${tech}`, () => {
    it(`[11.${String(suite)}.1] a request that keeps the rules is served; one that breaks them is INVALID_ARGUMENT`, async () => {
      server();
      client();
      grpcServer.mount({ controllers: [CheckedGrpc] });
      const address = await grpcServer.listen();
      const checked = GrpcClient.create('checked')
        .service(CheckedService)
        .target(`127.0.0.1:${String(address?.port)}`)
        .options({ timeoutMs: 5_000 })
        .attach();
      const ok = await checked.call('place', { sku: 'abc', quantity: 2, email: 'a@b.co' });
      expect(ok.sku).toBe('abc');
      const failed = await checked
        .call('place', { sku: 'x', quantity: 0, email: 'not-an-email' })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(failed).toBeInstanceOf(BadRequestError);
      const params = (failed as BadRequestError).params;
      expect((failed as BadRequestError).name).toBe('MessageInvalidError');
      expect(params['violations']).toEqual([
        { field: 'sku', rule: 'string.min_len' },
        { field: 'quantity', rule: 'int32.gt_lte' },
        { field: 'email', rule: 'string.email' },
      ]);
      // The values never leave the server.
      expect(JSON.stringify(params)).not.toContain('not-an-email');
    });
  });
}
