import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  logger,
  LogWriterProvider,
  LogWriterSetup,
  provider,
  testResets,
  type ConfigSource,
  type LogFormat,
  type LogLine,
  type LogWriterOptions,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { GrpcClient, GrpcClientTimeoutError, grpcServer } from '@leyyo/grpc';
// The suite's controller of SuiteService joins every server this file starts.
import { SuiteService } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';

/** A log writer of the test: keeps every line as JSON. */
class ArrayWriterProvider extends LogWriterProvider<string[]> {
  readonly formats: readonly LogFormat[] = ['json'];
  readonly native: string[];

  static create(out: string[]): LogWriterSetup<ArrayWriterProvider> {
    return new LogWriterSetup(undefined, (o, n) => new ArrayWriterProvider(n, out, o.writer));
  }

  protected constructor(name: string | undefined, out: string[], options?: LogWriterOptions) {
    super('array', name, options);
    this.native = out;
  }

  protected write(line: LogLine): void {
    this.native.push(this.json(line));
  }
}

const source = (values: Record<string, unknown>): ConfigSource => testTool.source(values, 'env');

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  logger.$testReset();
  config.$testReset();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

describe('duration thresholds of a client', () => {
  test('[grpc-t95] a slow call is logged by its kind; a failed one carries its duration', async () => {
    const out: string[] = [];
    ArrayWriterProvider.create(out).attach();
    config.load({ sources: [source({ LOG_FORMAT: 'json' })] });
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    ConnectClientProvider.create()
      .client({ timeoutMs: 5_000, durationThreshold: { warnMs: 20 } })
      .attach();
    grpcServer.mount();
    const address = await grpcServer.listen();
    const suite = GrpcClient.create('suite')
      .service(SuiteService)
      .target(`127.0.0.1:${String(address?.port)}`)
      .options({ durationThreshold: { warnMs: 50, errorMs: 400 } })
      .attach();
    // The first call opens the connection: slow, so it is not graded here. The margins are wide
    // (50 / 400 ms against calls of 100 / 450 ms), so a busy machine does not move a call's kind.
    await suite.call('wait', { ms: 1 }, { durationThreshold: { warnMs: 10_000 } });
    await suite.call('wait', { ms: 100 });
    await suite.call('wait', { ms: 450 });
    // The call's own thresholds win over the client's.
    await suite.call('wait', { ms: 100 }, { durationThreshold: { warnMs: 1_000 } });
    const slow = out
      .map(
        (l) =>
          JSON.parse(l) as { level: string; message: string; fields: { durationKind: string } },
      )
      .filter((l) => l.message === 'a grpc call was slow')
      .map((l) => [l.level, l.fields.durationKind]);
    testMatch.same(slow, [
      ['warn', 'warn'],
      ['error', 'error'],
    ]);
    const timedOut = await testTool.rejectionOf(
      suite.call('wait', { ms: 1_000 }, { timeoutMs: 100 }),
    );
    assert.ok(timedOut instanceof GrpcClientTimeoutError);
    const internal = timedOut.params['$internal'] as Record<string, unknown>;
    assert.equal(internal['durationKind'], 'warn');
    assert.equal(typeof internal['durationMs'], 'number');
  });

  test('[grpc-t96] a threshold that is not a positive whole number is a developer error', () => {
    assert.throws(
      () =>
        ConnectClientProvider.create()
          .client({ durationThreshold: { warnMs: 0 } })
          .attach(),
      testMatch.error({ code: 'leyyo.grpc.client.invalid-options' }),
    );
  });
});
