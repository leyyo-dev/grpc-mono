import { connect } from 'node:http2';
import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError, ServiceUnavailableError } from '@leyyo/core';
import { GrpcClient } from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { grpcSuite } from '@leyyo/grpc-testing';
import { GrpcJsClientProvider } from '@leyyo/grpc-grpcjs';
import { ConnectServerProvider } from '@leyyo/grpc-connect';

// The server of Connect, called by the client of GrpcJs.
grpcSuite(5, {
  server: (options) => ConnectServerProvider.create().grpc(options).attach(),
  client: (options) => GrpcJsClientProvider.create().client(options).attach(),
  target: (name, target, config) =>
    GrpcClient.create(name).service(SuiteService).target(target).options(config).attach(),
});

/** A Connect server of its own, outside the pool. */
class ListeningServer extends ConnectServerProvider {
  constructor() {
    super('listen-test', { grpc: { port: 0, host: '127.0.0.1', drainTimeoutMs: 100 } });
  }
}

/** A Connect server of its own with the idle limit given. */
class IdleServer extends ConnectServerProvider {
  constructor(idleTimeoutMs?: number) {
    super('idle-test', {
      grpc: { port: 0, host: '127.0.0.1', drainTimeoutMs: 100 },
      ...(idleTimeoutMs === undefined ? {} : { connect: { idleTimeoutMs } }),
    });
  }
}

describe('the HTTP/2 server of Connect', () => {
  test('[grpc-t86] an error of the server after it listens (EMFILE on accept) is logged, never thrown', async () => {
    const server = new ListeningServer();
    await server.listen();
    // Without a listener, emitting 'error' throws: an uncaught exception that ends the process.
    assert.doesNotThrow(() => server.native.emit('error', new ServiceUnavailableError()));
    await server.close();
  });

  test('[grpc-t87] a connection left idle is closed after idleTimeoutMs; 5 minutes by default', async () => {
    assert.equal(new IdleServer().idleTimeoutMs, 300_000);
    assert.equal(new IdleServer().isBaggageTrusted, undefined);
    assert.throws(() => new IdleServer(-1), DeveloperError);
    const server = new IdleServer(100);
    const { port } = await server.listen();
    const session = connect(`http://127.0.0.1:${String(port)}`);
    session.on('error', () => undefined);
    const closed = await Promise.race([
      new Promise<boolean>((resolve) => {
        session.once('close', () => {
          resolve(true);
        });
      }),
      new Promise<boolean>((resolve) => {
        setTimeout(() => {
          resolve(false);
        }, 2_000);
      }),
    ]);
    session.destroy();
    await server.close();
    assert.equal(closed, true);
  });
});
