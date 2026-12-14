import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type AnyClass,
  catalog,
  defineUnit,
  Fqn,
  lazyEntry,
  logger,
  type LogRecord,
  provider,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { GrpcClient, GrpcController, GrpcMethod, grpcServer } from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
  catalog.$testReset();
});

/** How a lazy unit's entry defines its class when it is imported. */
type Define = (fqn: string) => void;

/** The controller class of a lazy controller, as its module defines it: it serves `trace`. */
const traceClass = (fqn: string): AnyClass => {
  @Fqn(fqn)
  @GrpcController(SuiteService)
  class LazyTraceGrpc {
    @GrpcMethod('trace')
    trace(): { method: string } {
      return { method: `lazy ${fqn}` };
    }
  }
  return LazyTraceGrpc;
};

const defineTrace: Define = (fqn) => {
  traceClass(fqn);
};

interface LazyUnit {
  readonly fqn: string;
  /** How many times the unit's entry was imported. */
  imports: number;
  /** Whether its module defined the class (it evaluates once, like a module). */
  isDefined: boolean;
  /** Whether the next import fails, as a module with an error at its top level. */
  shouldFail: boolean;
}

let sequence = 0;

/**
 * Defines a unit whose entry defines the controller when it is imported, counting the imports.
 * Every call gives a new FQN: the catalog and the registry are global.
 */
const lazyUnit = (define: Define = defineTrace): LazyUnit => {
  sequence++;
  const fqn = `test.lazy.Trace${String(sequence)}Grpc`;
  const unit: LazyUnit = { fqn, imports: 0, isDefined: false, shouldFail: false };
  defineUnit(`test.lazy.Trace${String(sequence)}Unit`, {
    entries: {
      [fqn]: async () => {
        unit.imports++;
        // A real import resolves later; the calls that come meanwhile share it.
        await testTool.settle(5);
        if (unit.shouldFail) {
          unit.shouldFail = false;
          throw new TypeError('the module failed at its top level');
        }
        if (!unit.isDefined) {
          define(fqn);
          unit.isDefined = true;
        }
      },
    },
  });
  return unit;
};

/** Attaches a Connect server and client, mounts the given controllers and listens. */
const serve = async (controllers: readonly AnyClass[] = []) => {
  ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
  ConnectClientProvider.create().attach();
  grpcServer.mount({ controllers });
  const address = await grpcServer.listen();
  return GrpcClient.create('suite')
    .service(SuiteService)
    .target(`127.0.0.1:${String(address?.port)}`)
    .options({ timeoutMs: 5_000 })
    .attach();
};

/** Whether a logged line carries an error with `text` in it (its key, its message). */
const hasError = (line: LogRecord, text: string): boolean =>
  line.error !== undefined && JSON.stringify(line.error).includes(text);

/** The error of a call that failed with INTERNAL, as the client gives it. */
const internal = (e: unknown): boolean => {
  testMatch.like(e, { name: 'InternalServerError' });
  return true;
};

const tracePath = `/${SuiteService.typeName}/Trace`;

describe('a lazy gRPC controller', () => {
  test('[grpc-t180] its methods are served from the start without importing its class, which loads once on the first call', async () => {
    const lines = logger.$testCapture();
    const unit = lazyUnit();
    grpcServer.lazy(unit.fqn, { service: SuiteService, methods: ['trace'] });
    const client = await serve();
    assert.ok(grpcServer.paths.includes(tracePath));
    // Only the declared method: another one of the service is not served.
    assert.ok(!grpcServer.paths.includes(`/${SuiteService.typeName}/GetOrder`));
    await testTool.settle(10);
    assert.equal(unit.imports, 0);
    // The calls that come during the load share it.
    const answers = await Promise.all([client.call('trace', {}), client.call('trace', {})]);
    testMatch.same(
      answers.map((a) => (a as { method: string }).method),
      [`lazy ${unit.fqn}`, `lazy ${unit.fqn}`],
    );
    const again = (await client.call('trace', {})) as { method: string };
    assert.equal(again.method, `lazy ${unit.fqn}`);
    assert.equal(unit.imports, 1);
    assert.ok(lines.some((l) => l.message === 'lazy grpc controller loaded'));
  });

  test('[grpc-t181] declared by its lazyEntry, with its class imported before the start, it still loads on its first call', async () => {
    const unit = lazyUnit();
    grpcServer.lazy(lazyEntry<object>(unit.fqn), { service: SuiteService, methods: ['trace'] });
    // A class imported before the start (by other code) and given to the mount stays lazy.
    unit.isDefined = true;
    const early = traceClass(unit.fqn);
    const client = await serve([early]);
    assert.equal(unit.imports, 0);
    const answer = (await client.call('trace', {})) as { method: string };
    assert.equal(answer.method, `lazy ${unit.fqn}`);
    assert.equal(unit.imports, 1);
  });

  test('[grpc-t182] a load that fails fails the call with INTERNAL; the next call loads again', async () => {
    const lines = logger.$testCapture();
    const unit = lazyUnit();
    grpcServer.lazy(unit.fqn, { service: SuiteService, methods: ['trace'] });
    const client = await serve();
    unit.shouldFail = true;
    await assert.rejects(client.call('trace', {}), internal);
    assert.ok(
      lines.some(
        (l) =>
          l.message === 'a lazy grpc controller could not be loaded' &&
          hasError(l, 'leyyo.grpc.lazy-load-failed'),
      ),
    );
    const answer = (await client.call('trace', {})) as { method: string };
    assert.equal(answer.method, `lazy ${unit.fqn}`);
    assert.equal(unit.imports, 2);
  });

  test('[grpc-t183] a class whose methods differ from the declared ones, or that is no controller, fails its calls', async () => {
    const lines = logger.$testCapture();
    // Declared with two methods, but its class serves only `trace`.
    const all = lazyUnit();
    grpcServer.lazy(all.fqn, { service: SuiteService, methods: ['trace', 'getOrder'] });
    const plain = lazyUnit((fqn) => {
      @Fqn(fqn)
      class NotAController {
        wait(): string {
          return 'plain';
        }
      }
      return NotAController;
    });
    grpcServer.lazy(plain.fqn, { service: SuiteService, methods: ['wait'] });
    const client = await serve();
    assert.ok(grpcServer.paths.includes(tracePath));
    await assert.rejects(client.call('trace', {}), internal);
    assert.ok(lines.some((l) => hasError(l, 'leyyo.grpc.lazy-methods-mismatch')));
    await assert.rejects(client.call('wait', { ms: 1 }), internal);
    assert.ok(lines.some((l) => hasError(l, 'leyyo.grpc.lazy-not-a-controller')));
  });

  test('[grpc-t184] it is declared once, with a service and methods, before the mount, by an FQN a unit lists', () => {
    const unit = lazyUnit();
    assert.throws(
      () => {
        grpcServer.lazy('not a name!', { service: SuiteService });
      },
      testMatch.error({ code: 'leyyo.grpc.invalid-controller' }),
    );
    assert.throws(
      () => {
        grpcServer.lazy(unit.fqn, { service: SuiteService, methods: [] });
      },
      testMatch.error({ code: 'leyyo.grpc.no-methods' }),
    );
    grpcServer.lazy(unit.fqn, { service: SuiteService, methods: ['trace'] });
    assert.throws(
      () => {
        grpcServer.lazy(unit.fqn, { service: SuiteService });
      },
      testMatch.error({ code: 'leyyo.grpc.duplicate-controller' }),
    );
    // Its method taken by an eager controller too.
    @GrpcController(SuiteService)
    class TakenGrpc {
      @GrpcMethod('trace')
      trace(): object {
        return {};
      }
    }
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    assert.throws(
      () => grpcServer.mount({ controllers: [TakenGrpc] }),
      testMatch.error({ code: 'leyyo.grpc.duplicate-method' }),
    );
    assert.throws(
      () => {
        grpcServer.lazy(`${unit.fqn}Later`, { service: SuiteService });
      },
      testMatch.error({ code: 'leyyo.grpc.lazy-after-start' }),
    );
  });

  test('[grpc-t185] the mount fails for an FQN no unit lists, a service that is none, or a method the service lacks', () => {
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    const cases: readonly [() => void, string][] = [
      [
        () => {
          grpcServer.lazy('test.lazy.UnlistedGrpc', { service: SuiteService });
        },
        'leyyo.grpc.lazy-without-unit',
      ],
      [
        () => {
          grpcServer.lazy(lazyUnit().fqn, {
            service: class NoContract {
              readonly name = 'none';
            },
          });
        },
        'leyyo.grpc.invalid-service',
      ],
      [
        () => {
          grpcServer.lazy(lazyUnit().fqn, { service: SuiteService, methods: ['nothing'] });
        },
        'leyyo.grpc.unknown-method',
      ],
    ];
    for (const [declare, code] of cases) {
      grpcServer.$testReset();
      declare();
      assert.throws(() => grpcServer.mount({ controllers: [] }), testMatch.error({ code }));
    }
  });
});
