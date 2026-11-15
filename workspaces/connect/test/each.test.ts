import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { asl, provider, testResets, type ContextId } from '@leyyo/core';
import {
  GrpcClient,
  type GrpcClientProvider,
  GrpcController,
  GrpcMethod,
  grpcServer,
  type GrpcServerProvider,
} from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

/** What each call of the handler saw: its context and its parent. */
const seen: { context: ContextId | undefined; parent: ContextId | undefined }[] = [];

@GrpcController(SuiteService)
class EachGrpc {
  @GrpcMethod('echo', { each: true })
  echo(line: { sku: string; quantity: number }): { sku: string; quantity: number } | undefined {
    seen.push({ context: asl.contextId, parent: asl.parentIds?.at(-1) });
    if (line.sku === 'skip') {
      return undefined;
    }
    return { sku: line.sku.toUpperCase(), quantity: line.quantity * 2 };
  }
}

@GrpcController(SuiteService)
class WrongGrpc {
  @GrpcMethod('getOrder', { each: true })
  getOrder(): object {
    return {};
  }
}

afterEach(async () => {
  seen.length = 0;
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

async function* lines(): AsyncIterable<{ sku: string; quantity: number }> {
  for (const sku of ['a', 'skip', 'b']) {
    await Promise.resolve();
    yield { sku, quantity: 2 };
  }
}

for (const [index, [tech, server, client]] of pairs.entries()) {
  const suite = index + 1;

  describe(`[12.${String(suite)}] a bidi handler per request on ${tech}`, () => {
    test(`[12.${String(suite)}.1] each request runs in its own fork of the call; its answers go out in order`, async () => {
      server();
      client();
      grpcServer.mount({ controllers: [EachGrpc] });
      const address = await grpcServer.listen();
      const suiteClient = GrpcClient.create('suite')
        .service(SuiteService)
        .target(`127.0.0.1:${String(address?.port)}`)
        .options({ timeoutMs: 5_000 })
        .attach();
      const answers: string[] = [];
      for await (const line of suiteClient.callBidiStream('echo', lines())) {
        answers.push(`${line.sku}${String(line.quantity)}`);
      }
      testMatch.same(answers, ['A4', 'B4']);
      assert.equal(seen.length, 3);
      // Three contexts of their own, all forks of the one context of the call.
      assert.equal(new Set(seen.map((s) => s.context)).size, 3);
      assert.equal(new Set(seen.map((s) => s.parent)).size, 1);
    });
  });
}

describe('[12.3] each only on bidi', () => {
  test('[12.3.1] each on another kind of method is a developer error', () => {
    GrpcJsServerProvider.create().grpc({ port: 0 }).attach();
    assert.throws(
      () => grpcServer.mount({ controllers: [WrongGrpc] }),
      testMatch.error({ code: 'leyyo.grpc.each-not-bidi' }),
    );
  });
});
