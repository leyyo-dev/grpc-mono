import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import {
  CallDeadlineError,
  callSignal,
  logger,
  provider,
  testResets,
  type HandlerContext,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  GRPC_CALL,
  GrpcCallerGoneError,
  GrpcClient,
  type GrpcClientProvider,
  GrpcController,
  type GrpcInbound,
  GrpcMethod,
  grpcServer,
  type GrpcServerProvider,
} from '@leyyo/grpc';
import { SuiteService, type LineSchema } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

/** What a running handler saw: the signal its outgoing calls take, and the one of its call. */
const seen: { readonly call: AbortSignal | undefined; readonly transport: AbortSignal }[] = [];
let gate = Promise.withResolvers<undefined>();

/** Handlers that ignore both signals, as one that waits for a payment. */
@GrpcController(SuiteService)
class PaymentGrpc {
  @GrpcMethod('wait')
  async wait(input: { ms: number }, ctx: HandlerContext): Promise<{ wasAborted: boolean }> {
    seen.push({ call: callSignal.signal, transport: ctx.get(GRPC_CALL).signal });
    if (input.ms > 0) {
      await gate.promise;
    }
    return { wasAborted: false };
  }

  @GrpcMethod('echo', { each: true })
  async echo(
    line: { sku: string; quantity: number },
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof LineSchema>> {
    seen.push({ call: callSignal.signal, transport: ctx.get(GRPC_CALL).signal });
    if (line.quantity > 0) {
      await gate.promise;
    }
    return { sku: line.sku, quantity: line.quantity };
  }
}

const pairs: readonly [string, () => GrpcServerProvider, () => GrpcClientProvider][] = [
  [
    'grpc-js',
    () =>
      GrpcJsServerProvider.create()
        .grpc({ port: 0, host: '127.0.0.1', drainTimeoutMs: 50 })
        .attach(),
    () => GrpcJsClientProvider.create().attach(),
  ],
  [
    'connect',
    () =>
      ConnectServerProvider.create()
        .grpc({ port: 0, host: '127.0.0.1', drainTimeoutMs: 50 })
        .attach(),
    () => ConnectClientProvider.create().attach(),
  ],
];

/** Calls `wait`, whose handler runs once this settles; `failed` is the error the client gets. */
async function pay(
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ readonly failed: Promise<unknown> }> {
  grpcServer.mount({ controllers: [PaymentGrpc] });
  const address = await grpcServer.listen();
  const client = GrpcClient.create('suite')
    .service(SuiteService)
    .target(`127.0.0.1:${String(address?.port)}`)
    .options({ timeoutMs: 5_000 })
    .attach();
  const failed = testTool.rejectionOf(client.call('wait', { ms: 1 }, options));
  await testTool.until(() => seen.length === 1);
  assert.equal(seen[0]?.call?.aborted, false);
  return { failed };
}

/** Runs a call as a provider hands it over, without a socket. */
function handle(name: 'wait' | 'echo', inbound: Partial<GrpcInbound> & { signal: AbortSignal }) {
  const route = grpcServer.routes.find((r) => r.service.typeName === SuiteService.typeName);
  assert.ok(route !== undefined);
  return route.handle(SuiteService.method[name], { metadata: {}, ...inbound });
}

const waitMessage = (ms: number) => create(SuiteService.method.wait.input, { ms });

afterEach(async () => {
  gate.resolve(undefined);
  await grpcServer.close();
  gate = Promise.withResolvers<undefined>();
  seen.length = 0;
  await testResets.$testRun();
  logger.$testReset();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

describe.each(pairs)('the call signal of a handler on %s', (_tech, server, client) => {
  test('[grpc-t221] the outgoing calls of a handler end when the client cancels', async () => {
    server();
    client();
    const controller = new AbortController();
    const { failed } = await pay({ signal: controller.signal });
    controller.abort();
    await failed;
    await vi.waitFor(() => {
      assert.ok(seen[0]?.call?.reason instanceof GrpcCallerGoneError);
    });
  });

  test('[grpc-t222] a stop of the server cuts no outgoing call, also past its drain time', async () => {
    logger.$testCapture();
    server();
    client();
    const { failed } = await pay();
    await grpcServer.close();
    await failed;
    // The provider cut the call after the drain time; what the handler still does goes on.
    await vi.waitFor(() => {
      assert.equal(seen[0]?.transport.aborted, true);
    });
    await testTool.settle(20);
    assert.equal(seen[0]?.call?.aborted, false);
  });
});

describe('the call signal of a handler', () => {
  test('[grpc-t223] the deadline of the call ends its outgoing calls, whichever signal comes first', async () => {
    GrpcJsServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    grpcServer.mount({ controllers: [PaymentGrpc] });
    const controller = new AbortController();
    const deadline = new Date(Date.now() + 40);
    const answer = handle('wait', {
      message: waitMessage(1),
      signal: controller.signal,
      deadline,
    });
    await testTool.until(() => seen.length === 1);
    assert.equal(seen[0]?.call?.aborted, false);
    await testTool.until(() => Date.now() >= deadline.getTime());
    // The library's own signal of the deadline, which tells no reason.
    controller.abort();
    await vi.waitFor(() => {
      assert.ok(seen[0]?.call?.reason instanceof CallDeadlineError);
    });
    gate.resolve(undefined);
    await answer;
  });

  test('[grpc-t224] a handler that ended is let go: no listener stays and no late abort reaches it', async () => {
    GrpcJsServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    grpcServer.mount({ controllers: [PaymentGrpc] });
    const { signal, abort } = spied();
    const outcome = await handle('wait', { message: waitMessage(0), signal });
    assert.equal(outcome.ok, true);
    abort();
    assert.equal(seen[0]?.call?.aborted, false);
  });

  test('[grpc-t225] each request of a bidi stream has a signal of its own, let go when it ended', async () => {
    GrpcJsServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    grpcServer.mount({ controllers: [PaymentGrpc] });
    const { signal, abort } = spied(false);
    const { input } = SuiteService.method.echo;
    const outcome = await handle('echo', {
      messages: (async function* () {
        await Promise.resolve();
        yield create(input, { sku: 'quick', quantity: 0 });
        yield create(input, { sku: 'slow', quantity: 1 });
      })(),
      signal,
    });
    assert.ok(outcome.ok && 'stream' in outcome);
    const { stream } = outcome;
    const reading = (async () => {
      for await (const line of stream) {
        assert.ok(line);
      }
    })();
    await testTool.until(() => seen.length === 2);
    abort();
    assert.equal(seen[0]?.call?.aborted, false);
    assert.ok(seen[1]?.call?.reason instanceof GrpcCallerGoneError);
    gate.resolve(undefined);
    await reading;
  });
});

/** A transport's signal; `abort` checks first that every listener was taken off, unless told not to. */
function spied(isLetGo = true): { readonly signal: AbortSignal; readonly abort: () => void } {
  const controller = new AbortController();
  const { signal } = controller;
  const added = vi.spyOn(signal, 'addEventListener');
  const removed = vi.spyOn(signal, 'removeEventListener');
  return {
    signal,
    abort: () => {
      if (isLetGo) {
        assert.ok(added.mock.calls.length > 0);
        assert.equal(removed.mock.calls.length, added.mock.calls.length);
      }
      controller.abort();
    },
  };
}
