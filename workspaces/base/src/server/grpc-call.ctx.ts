import { defineAslRules, type AslRuleSet } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * What a gRPC call knows about itself, named after the OpenTelemetry semantic conventions
 * (`rpc.service`, `rpc.method`). Written once when the call starts; `status` when it ends. None
 * is propagated.
 * @see OpenTelemetry Semantic Conventions
 */
export interface GrpcCallFields {
  /** The full name of the service, e.g. `orders.v1.OrderService`. */
  readonly service: string;
  /** The method as the `.proto` names it, e.g. `GetOrder`. */
  readonly method: string;
  /** `unary`, `server-stream`, `client-stream` or `bidi`. */
  readonly type: string;
  /** The gRPC status code the call ended with, 0 when it succeeded. */
  readonly status: number;
}

/** The gRPC call of the running `grpc` context: `grpcCall.service`, `grpcCall.method`. */
export const grpcCall: AslRuleSet<GrpcCallFields> = defineAslRules<GrpcCallFields>(
  FQN.of('GrpcCall'),
  {
    service: { type: 'leyyo.core.PlainText', kinds: ['grpc'], attribute: 'rpc.service' },
    method: { type: 'leyyo.core.PlainText', kinds: ['grpc'], attribute: 'rpc.method' },
    type: { type: 'leyyo.core.PlainText', kinds: ['grpc'] },
    status: { type: 'leyyo.core.Integer', kinds: ['grpc'], attribute: 'rpc.grpc.status_code' },
  },
);
