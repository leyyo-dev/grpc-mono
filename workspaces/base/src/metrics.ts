import { testResets } from '@leyyo/core';

/** A counter of `@leyyo/app-infra`, as far as the gRPC server uses it. */
interface MetricCounter {
  inc(labels: Readonly<Record<string, string>>, value?: number): void;
}

/** A histogram of `@leyyo/app-infra`, as far as the gRPC server uses it. */
interface MetricHistogram {
  observe(labels: Readonly<Record<string, string>>, value: number): void;
}

/** The part of `metrics` of `@leyyo/app-infra` the gRPC server needs. */
export interface MetricFactory {
  createCounter(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricCounter;
  createHistogram(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricHistogram;
}

/**
 * The Prometheus metrics of the gRPC server. The labels carry the `grpc_` prefix, as in the
 * metrics of grpc-ecosystem: `@leyyo/app-infra` adds `service` (the application) to every metric,
 * and a label of the same name would replace it. Nothing is measured until the host attaches them,
 * which it does only when the application has imported `@leyyo/app-infra`.
 */
export interface GrpcMetrics {
  /** Creates the metrics once; later calls do nothing. */
  attach(factory: MetricFactory): void;
  /**
   * Counts a finished call by the name of its status code (`OK`, `NOT_FOUND`, ...) and observes
   * how long it took; a streaming call is counted once, when its stream ends.
   */
  handled(service: string, method: string, code: string, seconds: number): void;
  /** Only for tests: forgets the metrics, so another factory can be attached. */
  $testReset(): void;
}

class GrpcMetricsImpl implements GrpcMetrics {
  private _handled: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  attach(factory: MetricFactory): void {
    if (this._handled !== undefined) {
      return;
    }
    this._handled = factory.createCounter({
      name: 'grpc_server_handled_total',
      help: 'gRPC calls the server finished, by the name of their status code',
      labelNames: ['grpc_service', 'grpc_method', 'grpc_code'],
    });
    this._duration = factory.createHistogram({
      name: 'grpc_server_handling_seconds',
      help: 'How long the server took to finish a gRPC call, streams until their end',
      labelNames: ['grpc_service', 'grpc_method'],
    });
  }

  handled(service: string, method: string, code: string, seconds: number): void {
    this._handled?.inc({ grpc_service: service, grpc_method: method, grpc_code: code });
    this._duration?.observe({ grpc_service: service, grpc_method: method }, seconds);
  }

  $testReset(): void {
    this._handled = undefined;
    this._duration = undefined;
  }
}

/** The metrics of the gRPC server of the process. */
export const grpcMetrics: GrpcMetrics = new GrpcMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.grpc.metrics', () => {
  grpcMetrics.$testReset();
});
