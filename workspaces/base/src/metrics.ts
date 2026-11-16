import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/**
 * The Prometheus metrics of the gRPC server, created through `metricFactory` of `@leyyo/core` at
 * their first use. The labels carry the `grpc_` prefix, as in the metrics of grpc-ecosystem: the
 * metrics package adds `service` (the application) to every metric, and a label of the same name
 * would replace it. Nothing is measured until the application plugs a metrics package into the
 * core.
 */
export interface GrpcMetrics {
  /**
   * Counts a finished call by the name of its status code (`OK`, `NOT_FOUND`, ...) and observes
   * how long it took; a streaming call is counted once, when its stream ends.
   */
  handled(service: string, method: string, code: string, seconds: number): void;
  /** Only for tests: forgets the metrics; they are created again at their first use. */
  $testReset(): void;
}

/** The metrics, once created. */
interface GrpcMetricSet {
  readonly handled: MetricCounter;
  readonly duration: MetricHistogram;
}

class GrpcMetricsImpl implements GrpcMetrics {
  private _metrics: GrpcMetricSet | undefined;

  handled(service: string, method: string, code: string, seconds: number): void {
    const metrics = this._create();
    metrics.handled.inc({ grpc_service: service, grpc_method: method, grpc_code: code });
    metrics.duration.observe({ grpc_service: service, grpc_method: method }, seconds);
  }

  $testReset(): void {
    this._metrics = undefined;
  }

  /** Creates the metrics in `metricFactory` once. */
  private _create(): GrpcMetricSet {
    this._metrics ??= {
      handled: metricFactory.createCounter({
        name: 'grpc_server_handled_total',
        help: 'gRPC calls the server finished, by the name of their status code',
        labelNames: ['grpc_service', 'grpc_method', 'grpc_code'],
      }),
      duration: metricFactory.createHistogram({
        name: 'grpc_server_handling_seconds',
        help: 'How long the server took to finish a gRPC call, streams until their end',
        labelNames: ['grpc_service', 'grpc_method'],
      }),
    };
    return this._metrics;
  }
}

/** The metrics of the gRPC server of the process. */
export const grpcMetrics: GrpcMetrics = new GrpcMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.grpc.metrics', () => {
  grpcMetrics.$testReset();
});
