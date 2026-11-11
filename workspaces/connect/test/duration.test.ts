import { afterEach, describe, expect, it } from 'vitest';
import {
  config,
  logger,
  LogWriterProvider,
  LogWriterSetup,
  provider,
  testResets,
  type ConfigSource,
  type DeveloperError,
  type LogFormat,
  type LogLine,
  type LogWriterOptions,
} from '@leyyo/core';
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

const source = (values: Record<string, unknown>): ConfigSource => ({
  name: 'env',
  keys: () => Object.keys(values),
  get: (key) => values[key],
});

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  logger.$testReset();
  config.$testReset();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

describe('[13.1] duration thresholds of a client', () => {
  it('[13.1.1] a slow call is logged by its kind; a failed one carries its duration', async () => {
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
      .options({ durationThreshold: { warnMs: 30, errorMs: 60 } })
      .attach();
    // The first call opens the connection: slow, so it is not graded here.
    await suite.call('wait', { ms: 1 }, { durationThreshold: { warnMs: 10_000 } });
    await suite.call('wait', { ms: 40 });
    await suite.call('wait', { ms: 80 });
    // The call's own thresholds win over the client's.
    await suite.call('wait', { ms: 40 }, { durationThreshold: { warnMs: 1_000 } });
    const slow = out
      .map(
        (l) =>
          JSON.parse(l) as { level: string; message: string; fields: { durationKind: string } },
      )
      .filter((l) => l.message === 'a grpc call was slow')
      .map((l) => [l.level, l.fields.durationKind]);
    expect(slow).toEqual([
      ['warn', 'warn'],
      ['error', 'error'],
    ]);
    const timedOut = await suite.call('wait', { ms: 500 }, { timeoutMs: 30 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(timedOut).toBeInstanceOf(GrpcClientTimeoutError);
    expect((timedOut as GrpcClientTimeoutError).params['durationKind']).toBe('warn');
    expect(typeof (timedOut as GrpcClientTimeoutError).params['durationMs']).toBe('number');
  });

  it('[13.1.2] a threshold that is not a positive whole number is a developer error', () => {
    expect(() =>
      ConnectClientProvider.create()
        .client({ durationThreshold: { warnMs: 0 } })
        .attach(),
    ).toThrow(
      expect.objectContaining({ code: 'leyyo.grpc.client.invalid-options' }) as DeveloperError,
    );
  });
});
