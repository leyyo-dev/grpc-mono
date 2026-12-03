import { createConnection } from 'node:net';
import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider, ServiceUnavailableError, testResets } from '@leyyo/core';
import { grpcServer, GrpcServerHost, GrpcServerProvider } from '@leyyo/grpc';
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
