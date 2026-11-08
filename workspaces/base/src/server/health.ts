import { create, type DescMethod, type Message } from '@bufbuild/protobuf';
import {
  Health,
  HealthCheckResponse_ServingStatus as ServingStatus,
  HealthCheckResponseSchema,
  type HealthCheckRequest,
} from '../gen/grpc/health/v1/health_pb.ts';
import type { GrpcStream } from '../wire/stream.ts';
import type { GrpcInbound, GrpcOutcome, GrpcServiceRoute } from './provider.ts';
import { testResets } from '@leyyo/core';

/** The part of `health` of `@leyyo/app-infra` the gRPC health service reads. */
export interface HealthReporter {
  /** The readiness report; its `status` is `UP`, `DEGRADED` or `DOWN`. */
  check(): Promise<{ readonly status: string }>;
}

/** What the health service of a running server knows about it. */
export interface GrpcHealthTarget {
  /** Whether the server serves a service of this full name, e.g. `orders.v1.OrderService`. */
  isMounted(service: string): boolean;
  /** Aborted when the server starts to close; every status is `NOT_SERVING` from then on. */
  readonly closing: AbortSignal;
}

/**
 * The standard gRPC health protocol, `grpc.health.v1.Health`, served next to the controllers so
 * Kubernetes `grpc:` probes work. The status comes from the readiness report of
 * `@leyyo/app-infra` once the host gave it (`UP` and `DEGRADED` are `SERVING`, `DOWN` and a
 * shutdown `NOT_SERVING`); without it the server is `SERVING` while it runs.
 */
export interface GrpcHealth {
  /** How long `Watch` waits between two looks at the status, in milliseconds. */
  readonly watchIntervalMs: number;
  /** Takes the status from this report from now on; the host gives `health` of `@leyyo/app-infra`. */
  use(reporter: HealthReporter): void;
  /**
   * The status of a service: `""` is the whole server, a named one is `SERVICE_UNKNOWN` when the
   * server does not serve it, else the status of the whole server.
   */
  statusOf(service: string, target: GrpcHealthTarget): Promise<ServingStatus>;
  /** The route of `grpc.health.v1.Health` for a server. */
  route(target: GrpcHealthTarget): GrpcServiceRoute;
  /** Only for tests: forgets the report and sets how often `Watch` looks (5 000 ms by default). */
  $testReset(watchIntervalMs?: number): void;
}

/** How long `Watch` waits between two looks at the status by default. */
const WATCH_INTERVAL_MS = 5_000;

/** Waits `ms`, or less when the signal aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

/**
 * The answers of `Watch`: the status now, then every change, until the client leaves. When the
 * server closes, the last answer is `NOT_SERVING` and the stream ends, so it never holds up the
 * drain.
 */
class WatchStream implements GrpcStream {
  readonly failure = undefined;
  private readonly _status: () => Promise<ServingStatus>;
  private readonly _signal: AbortSignal;
  private readonly _closing: AbortSignal;
  private readonly _intervalMs: number;

  constructor(
    status: () => Promise<ServingStatus>,
    signal: AbortSignal,
    closing: AbortSignal,
    intervalMs: number,
  ) {
    this._status = status;
    this._signal = signal;
    this._closing = closing;
    this._intervalMs = intervalMs;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Message> {
    const stop = AbortSignal.any([this._signal, this._closing]);
    let last: ServingStatus | undefined;
    while (!this._signal.aborted) {
      const status = await this._status();
      if (status !== last) {
        last = status;
        yield create(HealthCheckResponseSchema, { status });
      }
      if (this._closing.aborted) {
        return;
      }
      await sleep(this._intervalMs, stop);
    }
  }
}

class GrpcHealthImpl implements GrpcHealth {
  private _reporter: HealthReporter | undefined;
  private _watchIntervalMs = WATCH_INTERVAL_MS;

  get watchIntervalMs(): number {
    return this._watchIntervalMs;
  }

  use(reporter: HealthReporter): void {
    this._reporter = reporter;
  }

  async statusOf(service: string, target: GrpcHealthTarget): Promise<ServingStatus> {
    if (service !== '' && !target.isMounted(service)) {
      return ServingStatus.SERVICE_UNKNOWN;
    }
    if (target.closing.aborted) {
      return ServingStatus.NOT_SERVING;
    }
    if (this._reporter === undefined) {
      return ServingStatus.SERVING;
    }
    try {
      const { status } = await this._reporter.check();
      return status === 'UP' || status === 'DEGRADED'
        ? ServingStatus.SERVING
        : ServingStatus.NOT_SERVING;
    } catch {
      // A report that cannot be made is a server that should not take calls.
      return ServingStatus.NOT_SERVING;
    }
  }

  route(target: GrpcHealthTarget): GrpcServiceRoute {
    return {
      service: Health,
      methods: [Health.method.check, Health.method.watch],
      handle: (method, call) => this._handle(method, call, target),
    };
  }

  $testReset(watchIntervalMs = WATCH_INTERVAL_MS): void {
    this._reporter = undefined;
    this._watchIntervalMs = watchIntervalMs;
  }

  /** Answers `Check` once, or opens the stream of `Watch`. */
  private async _handle(
    method: DescMethod,
    call: GrpcInbound,
    target: GrpcHealthTarget,
  ): Promise<GrpcOutcome> {
    const service = (call.message as HealthCheckRequest | undefined)?.service ?? '';
    if (method.methodKind === 'server_streaming') {
      const stream = new WatchStream(
        () => this.statusOf(service, target),
        call.signal,
        target.closing,
        this._watchIntervalMs,
      );
      return { ok: true, stream };
    }
    const status = await this.statusOf(service, target);
    if (status === ServingStatus.SERVICE_UNKNOWN) {
      return {
        ok: false,
        failure: { code: 5, message: `unknown service ${service}`, details: [] },
      };
    }
    return { ok: true, message: create(HealthCheckResponseSchema, { status }) };
  }
}

/** The gRPC health service of the process. */
export const grpcHealth: GrpcHealth = new GrpcHealthImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.grpc.health', () => {
  grpcHealth.$testReset();
});
