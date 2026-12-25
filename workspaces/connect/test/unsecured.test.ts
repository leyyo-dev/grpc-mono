import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  ConflictError,
  defineCheck,
  developerTodos,
  developerWarnings,
  provider,
  registry,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { GrpcClient, GrpcController, GrpcMethod, grpcServer } from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';
import { NamedGrpc } from './fixtures-app/named.grpc.ts';
import { ProbeGrpc } from './fixtures-package/probe.grpc.ts';

/** A security middleware as `@leyyo/security` tags its own: `security`. */
const securedDef = defineCheck({
  fqn: 'unsecured_test.Secured',
  contexts: ['grpc'],
  tags: ['security'],
  failure: ConflictError,
  defaultCallback: () => true,
});
const Secured = securedDef.factory(() => securedDef.decorate(undefined));

/** A decorator tagged `opens-security`, as `@Public` of `@leyyo/security` is. */
const openDef = registry.define({
  fqn: 'unsecured_test.Open',
  targets: ['class', 'method'],
  tags: ['security', 'opens-security'],
});
const Open = openDef.factory(() => openDef.decorate());

@GrpcController(SuiteService)
class ShopGrpc {
  @GrpcMethod('trace')
  trace(): object {
    return { method: 'open' };
  }

  @GrpcMethod('getOrder')
  @Secured()
  getOrder(): object {
    return { id: 7n };
  }
}

@GrpcController(SuiteService)
@Open()
class StockGrpc {
  @GrpcMethod('wait')
  wait(): object {
    return { wasAborted: false };
  }
}

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
  config.$testReset();
});

/** Mounts the controllers on grpc-js under `env` and gives a client of the suite's service. */
async function serve(
  env: Record<string, string>,
  controllers: (new () => unknown)[] = [ShopGrpc, StockGrpc, ProbeGrpc],
): Promise<GrpcClient<typeof SuiteService>> {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
  config.$testReset();
  config.load({ sources: [testTool.source(env)] });
  GrpcJsServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
  GrpcJsClientProvider.create().attach();
  grpcServer.mount({ controllers });
  const address = await grpcServer.listen();
  return (
    GrpcClient.create('suite')
      .service(SuiteService)
      .target(`127.0.0.1:${String(address?.port)}`)
      // A service of the same system: its errors are revived, with their messages.
      .options({ timeoutMs: 5_000, audience: 'internal' })
      .attach()
  );
}

/** The targets of the `leyyo.grpc.method.unsecured` warnings from now on, until the test ends. */
function warned(): { (): unknown[]; clear(): void } {
  const spy = vi.spyOn(developerWarnings, 'warn');
  const written = vi.spyOn(developerTodos, 'write').mockImplementation(() => undefined);
  onTestFinished(() => {
    spy.mockRestore();
    written.mockRestore();
  });
  const targets = (): unknown[] =>
    spy.mock.calls
      .filter((c) => c[0] === 'leyyo.grpc.method.unsecured')
      .map((c) => c[2]?.['target']);
  return Object.assign(targets, {
    clear: () => {
      spy.mockClear();
    },
  });
}

/**
 * A client stream without requests.
 * @yields {object} nothing.
 */
async function* none(): AsyncIterable<{ sku: string; quantity: number }> {
  // Ends at once.
}

describe('methods without security', () => {
  test('[grpc-t144] a method with neither security nor @Public is warned of; in development it runs', async () => {
    const targets = warned();
    for (const env of [{ DEPLOY_ENV: 'development' }, { NODE_ENV: 'test' }]) {
      targets.clear();
      const client = await serve(env);
      testMatch.same(targets(), ['ShopGrpc.trace']);
      testMatch.like(await client.call('trace', {}), { method: 'open' });
    }
  });

  test('[grpc-t145] in production and staging it answers INTERNAL with a developer error; security, @Public and a Leyyo controller keep it open', async () => {
    for (const env of [{ DEPLOY_ENV: 'production' }, { NODE_ENV: 'staging' }]) {
      const client = await serve(env);
      await assert.rejects(client.call('trace', {}), (e: unknown) => {
        testMatch.like(e, { name: 'InternalServerError', message: 'Internal error' });
        return true;
      });
      testMatch.like(await client.call('getOrder', { orderId: 7n }), { id: 7n });
      testMatch.like(await client.call('wait', { ms: 0 }), { wasAborted: false });
      testMatch.like(await client.callClientStream('sum', none()), { sku: 'ok' });
    }
  });

  test('[grpc-t146] GRPC_SERVER_SHOULD_CLOSE_UNSECURED_HANDLERS=false keeps it open in production, with the warning', async () => {
    const targets = warned();
    const client = await serve({
      DEPLOY_ENV: 'production',
      GRPC_SERVER_SHOULD_CLOSE_UNSECURED_HANDLERS: 'false',
    });
    testMatch.same(targets(), ['ShopGrpc.trace']);
    testMatch.like(await client.call('trace', {}), { method: 'open' });
  });

  test('[grpc-t215] a controller of the application named leyyo.* is checked too; one of a package is not', async () => {
    const targets = warned();
    const client = await serve({ DEPLOY_ENV: 'production' }, [NamedGrpc, ProbeGrpc]);
    testMatch.same(targets(), ['NamedGrpc.trace']);
    await assert.rejects(client.call('trace', {}), /Internal error/);
    testMatch.like(await client.callClientStream('sum', none()), { sku: 'ok' });
  });
});
