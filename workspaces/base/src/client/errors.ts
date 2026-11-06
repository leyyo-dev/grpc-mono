import { BadGatewayError, BaseError, ErrorDef, GatewayTimeoutError } from '@leyyo/core';

/** The call passed its deadline before an answer came. */
@ErrorDef({
  message: '{{path}} at {{target}} did not answer within {{timeoutMs}} ms',
  fqn: 'leyyo.grpc.GrpcClientTimeoutError',
})
export class GrpcClientTimeoutError extends GatewayTimeoutError {}

/** The server could not be reached, or the connection broke before an answer. */
@ErrorDef({
  message: '{{path}} could not reach {{target}}',
  fqn: 'leyyo.grpc.GrpcClientNetworkError',
})
export class GrpcClientNetworkError extends BadGatewayError {}

/** The caller canceled the call through its signal; not a failure. */
@ErrorDef({
  message: '{{path}} at {{target}} was canceled',
  fqn: 'leyyo.grpc.GrpcClientCanceledError',
})
export class GrpcClientCanceledError extends BaseError {}
