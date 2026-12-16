import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConflictError, provider, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  GrpcClient,
  GrpcController,
  GrpcErrorFilter,
  grpcErrorFilters,
  GrpcMethod,
  grpcServer,
} from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

@GrpcController(SuiteService)
@GrpcErrorFilter(({ standard }) => ({ ...standard, code: 9 }))
class FilteredGrpc {
  @GrpcMethod('trace')
  @GrpcErrorFilter(({ standard }) => ({ ...standard, code: 5 }))
  trace(): object {
    throw new ConflictError();
  }

  @GrpcMethod('getOrder')
  getOrder(): object {
    throw new ConflictError();
  }
}

@GrpcController(SuiteService)
class PlainGrpc {
  @GrpcMethod('wait')
  wait(): object {
    throw new ConflictError();
  }
}

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
  config.$testReset();
});

/** Mounts the controllers on grpc-js and gives a client of the suite's service. */
async function serve(): Promise<GrpcClient<typeof SuiteService>> {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: 'development' })] });
  GrpcJsServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
  GrpcJsClientProvider.create().attach();
  grpcServer.mount({ controllers: [FilteredGrpc, PlainGrpc] });
  const address = await grpcServer.listen();
  return GrpcClient.create('suite')
    .service(SuiteService)
    .target(`127.0.0.1:${String(address?.port)}`)
    .options({ timeoutMs: 5_000 })
    .attach();
}

/** The name of the error a call rejects with. */
async function nameOf(call: Promise<unknown>): Promise<string> {
  const error = await testTool.rejectionOf(call);
  return (error as Error).name;
}

describe('error filters (grpc-21)', () => {
  test("[grpc-t187] the filters of a method come first, then its controller's, then the application's", async () => {
    grpcErrorFilters.add(({ standard }) => ({ ...standard, code: 8 }));
    const client = await serve();
    // The status of the failure decides the class the client throws: NOT_FOUND, FAILED_PRECONDITION
    // and RESOURCE_EXHAUSTED instead of ALREADY_EXISTS.
    assert.equal(await nameOf(client.call('trace', {})), 'NotFoundError');
    assert.equal(await nameOf(client.call('getOrder', { orderId: 7n })), 'PreconditionFailedError');
    assert.equal(await nameOf(client.call('wait', { ms: 0 })), 'TooManyRequestsError');
  });

  test('[grpc-t188] a filter that throws is skipped; without an answer the standard failure goes', async () => {
    const seen: string[] = [];
    grpcErrorFilters.add(() => {
      throw new TypeError('a broken filter');
    });
    grpcErrorFilters.add(({ error, standard }) => {
      seen.push(`${error.name}:${String(standard.code)}`);
      return undefined;
    });
    const client = await serve();
    const error = await testTool.rejectionOf(client.call('wait', { ms: 0 }));
    testMatch.like(error, { name: 'ConflictError' });
    testMatch.same(seen, ['ConflictError:6']);
  });
});
