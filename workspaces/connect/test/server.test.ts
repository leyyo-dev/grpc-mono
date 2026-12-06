import { createConnection } from 'node:net';
import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { Injectable, OnServe, provider, ServiceUnavailableError, testResets } from '@leyyo/core';
import { grpcServer, GrpcServerHost, GrpcServerProvider } from '@leyyo/grpc';
import { testTool } from '@leyyo/core/testing';
// Importing the suite defines its controller of SuiteService; nothing lists it anywhere.
import { SuiteService } from '@leyyo/grpc/testing';
import { ConnectServerProvider } from '@leyyo/grpc-connect';

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
});

/** Attaches a Connect server on a free port of loopback. */
function attach(): void {
  ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1', drainTimeoutMs: 100 }).attach();
}

/** Whether a TCP connection to `port` of loopback is refused: nothing listens there. */
function isRefused(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', (e: NodeJS.ErrnoException) => {
      resolve(e.code === 'ECONNREFUSED');
    });
  });
}

describe('the gRPC server', () => {
  test('[grpc-t174] a host on the global container serves every controller the process imported', async () => {
    attach();
    const host = new GrpcServerHost();
    host.start();
    await host.listen();
    assert.ok(grpcServer.paths.includes(`/${SuiteService.typeName}/GetOrder`));
  });

  test('[grpc-t178] a failed serve hook closes the listening socket during rollback', async () => {
    attach();
    let port: number | undefined;

    @Injectable()
    class BrokenServe {
      @OnServe({ after: [GrpcServerHost] })
      async serve(): Promise<void> {
        port = (await grpcServer.listen())?.port;
        throw new Error('injected serve failure');
      }
    }

    const lifecycle = testTool.lifecycle([GrpcServerHost, BrokenServe]);
    await assert.rejects(lifecycle.start());
    assert.equal(lifecycle.state, 'failed');
    assert.ok(port !== undefined && port > 0);
    assert.equal(await isRefused(port), true);
  });

  test('[grpc-t179] a bind that finishes after the close deadline is closed without publishing its address', async () => {
    attach();
    const host = new GrpcServerHost();
    host.start();
    const server = provider.find(GrpcServerProvider);
    assert.ok(server !== undefined);
    const bind = server.listen.bind(server);
    const gate = Promise.withResolvers<undefined>();
    const listening = vi.spyOn(server, 'listen').mockImplementationOnce(async () => {
      await gate.promise;
      return bind();
    });
    const close = vi.spyOn(server, 'close');
    const opening = grpcServer.listen();

    try {
      await host.stop({ stage: 'drain', timeoutMs: 40, signal: new AbortController().signal });
      assert.deepEqual(close.mock.calls, [[0]]);
      assert.equal(grpcServer.address, undefined);
      assert.throws(() => {
        host.start();
      }, ServiceUnavailableError);

      gate.resolve(undefined);
      const late = await opening;
      assert.ok(late !== undefined && late.port > 0);
      await vi.waitFor(async () => {
        assert.equal(await isRefused(late.port), true);
      });
      assert.deepEqual(close.mock.calls, [[0], [0]]);
      assert.equal(grpcServer.address, undefined);
    } finally {
      gate.resolve(undefined);
      await opening;
      await server.close();
      close.mockRestore();
      listening.mockRestore();
    }
  });

  test('[grpc-t175] a failed start is tried again by the next listen; close waits for a start under way', async () => {
    attach();
    grpcServer.mount();
    const server = provider.find(GrpcServerProvider);
    assert.ok(server !== undefined);
    const listened = vi
      .spyOn(server, 'listen')
      .mockRejectedValueOnce(new ServiceUnavailableError());
    await assert.rejects(grpcServer.listen(), ServiceUnavailableError);
    const address = await grpcServer.listen();
    assert.equal(listened.mock.calls.length, 2);
    assert.ok(address !== undefined && address.port > 0);
    await grpcServer.close();
    listened.mockRestore();

    // A close while the start runs waits for it and closes the server it opened.
    grpcServer.mount();
    const starting = grpcServer.listen();
    await grpcServer.close();
    const started = await starting;
    assert.ok(started !== undefined);
    assert.equal(await isRefused(started.port), true);
  });
});
