import { createConnection } from 'node:net';
import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  Injectable,
  logger,
  OnBootstrap,
  OnReady,
  provider,
  type ProviderFactory,
  ServiceUnavailableError,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  type GrpcAddress,
  grpcServer,
  GrpcServerHost,
  GrpcServerProvider,
  GrpcServerSetup,
  type GrpcServerSetupOptions,
  type GrpcServiceRoute,
} from '@leyyo/grpc';
import { ConnectServerProvider } from '@leyyo/grpc-connect';

/** What the server of this file did, in order. */
const calls: string[] = [];

/** How the next server of a test listens; set by the test before the attach. */
const listening: { fail: Error | undefined } = { fail: undefined };

/** A server that opens no port: it notes the services it is given, its listen and its close. */
class LateServerProvider extends GrpcServerProvider<undefined> {
  readonly native = undefined;

  static create(): GrpcServerSetup<LateServerProvider> {
    const factory: ProviderFactory<LateServerProvider, GrpcServerSetupOptions> = (o, n) =>
      new LateServerProvider(n, o);
    return new GrpcServerSetup(undefined, factory);
  }

  protected constructor(name: string | undefined, options: Readonly<GrpcServerSetupOptions>) {
    super('late', name, options.grpc);
  }

  addService(route: GrpcServiceRoute): void {
    calls.push(`service:${route.service.typeName}`);
  }

  listen(): Promise<GrpcAddress> {
    calls.push('listen');
    if (listening.fail !== undefined) {
      return Promise.reject(listening.fail);
    }
    return Promise.resolve({ host: this.host, port: 50052 });
  }

  close(): Promise<void> {
    calls.push('close');
    return Promise.resolve();
  }
}

/** What the application's hooks of a test do; set by the test before the start. */
const steps: { bootstrap: () => void; ready: () => void } = {
  bootstrap: () => undefined,
  ready: () => undefined,
};

/** An application class whose hooks run after the host's. */
@Injectable()
class AppSetup {
  @OnBootstrap()
  attach(): void {
    steps.bootstrap();
  }

  @OnReady({ after: [GrpcServerHost] })
  use(): void {
    steps.ready();
  }
}

/** An application class whose ready hook says it runs before `GrpcServerHost`. */
@Injectable()
class EarlySetup {
  @OnReady({ before: [GrpcServerHost] })
  attach(): void {
    LateServerProvider.create().attach();
  }
}

// No controller is listed: an application with one and no server is refused at ready.
const HOSTS = [GrpcServerHost, AppSetup];
const HEALTH = 'service:grpc.health.v1.Health';

/** Whether a TCP connection to `port` of loopback is taken: something listens there. */
function isTaken(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      resolve(false);
    });
  });
}

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  calls.length = 0;
  listening.fail = undefined;
  steps.bootstrap = () => undefined;
  steps.ready = () => undefined;
  vi.restoreAllMocks();
});

describe('a server attached after the gRPC server host mounted (record-39)', () => {
  test('[grpc-t194] a server attached in a bootstrap hook is mounted by the host, which mounts at ready: it listens at serve and closes at the stop', async () => {
    steps.bootstrap = () => {
      LateServerProvider.create().attach();
    };
    steps.ready = () => {
      calls.push('ready');
    };
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    await lifecycle.stop();
    testMatch.same(calls, [HEALTH, 'ready', 'listen', 'close']);
  });

  test('[grpc-t195] a server attached in a ready hook after the host is mounted in the attach, once, listens at serve and closes at the stop', async () => {
    steps.ready = () => {
      LateServerProvider.create().attach();
      // Mounted in the attach itself; the listen waits for serve.
      calls.push('attached');
    };
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    try {
      testMatch.like(grpcServer.address, { port: 50052 });
    } finally {
      await lifecycle.stop();
    }
    testMatch.same(calls, [HEALTH, 'attached', 'listen', 'close']);
  });

  test('[grpc-t196] a late server that cannot listen fails the start with its own error, at listen of the host', async () => {
    const refused = new ServiceUnavailableError({ provider: 'late' });
    listening.fail = refused;
    steps.ready = () => {
      LateServerProvider.create().attach();
    };
    const lifecycle = testTool.lifecycle(HOSTS);
    const error = (await testTool.rejectionOf(lifecycle.start())) as BaseError;
    testMatch.like(error.params, { target: 'GrpcServerHost', member: 'listen' });
    assert.equal(error.$causes[0], refused);
    assert.equal(lifecycle.state, 'failed');
    testMatch.same(calls, [HEALTH, 'listen', 'close']);
  });

  test('[grpc-t197] a server attached while the application runs is mounted and listens at once, a Connect server on its port; one that cannot listen is logged as an error', async () => {
    const lifecycle = testTool.lifecycle(HOSTS);
    await lifecycle.start();
    try {
      ConnectServerProvider.create()
        .grpc({ port: 0, host: '127.0.0.1', drainTimeoutMs: 100 })
        .attach();
      const address = await grpcServer.listen();
      assert.ok(address !== undefined && address.port > 0);
      assert.equal(await isTaken(address.port), true);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(grpcServer.address, undefined);
    await testResets.$testRun();
    provider.$testClear('grpc-server');

    const again = testTool.lifecycle(HOSTS);
    await again.start();
    const lines = logger.$testCapture();
    try {
      listening.fail = new ServiceUnavailableError({ provider: 'late' });
      LateServerProvider.create().attach();
      await testTool.until(() =>
        lines.some(
          (line) => line.message === 'A gRPC server attached after the start failed to listen',
        ),
      );
      assert.equal(grpcServer.address, undefined);
    } finally {
      await again.stop();
    }
  });

  test('[grpc-t198] a server attached in time, or in a ready hook that says before: [GrpcServerHost], is mounted and listens once; one attached after the stop is not mounted', async () => {
    const lifecycle = testTool.lifecycle([GrpcServerHost, EarlySetup]);
    await lifecycle.start();
    await lifecycle.stop();
    testMatch.same(calls, [HEALTH, 'listen', 'close']);
    calls.length = 0;
    await testResets.$testRun();
    provider.$testClear('grpc-server');

    LateServerProvider.create().attach();
    const host = new GrpcServerHost();
    host.start();
    await host.listen();
    await host.stop();
    testMatch.same(calls, [HEALTH, 'listen', 'close']);
    calls.length = 0;
    await testResets.$testRun();
    provider.$testClear('grpc-server');

    // The watch ended with the stop.
    LateServerProvider.create().attach();
    await testTool.flush();
    testMatch.same(calls, []);
  });

  test('[grpc-t199] a host by hand mounts a late server in its attach and listens at listen; a test reset ends the watch', async () => {
    const host = new GrpcServerHost();
    host.start();
    LateServerProvider.create().attach();
    testMatch.same(calls, [HEALTH]);
    await host.listen();
    await host.stop();
    testMatch.same(calls, [HEALTH, 'listen', 'close']);
    calls.length = 0;
    await testResets.$testRun();
    provider.$testClear('grpc-server');

    new GrpcServerHost().start();
    await testResets.$testRun();
    LateServerProvider.create().attach();
    await testTool.flush();
    testMatch.same(calls, []);
  });
});
