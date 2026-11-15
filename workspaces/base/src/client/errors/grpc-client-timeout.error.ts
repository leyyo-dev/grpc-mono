import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';

/** The call passed its deadline before an answer came. */
@ErrorDef({
  message: '{{path}} at {{target}} did not answer within {{timeoutMs}} ms',
  fqn: 'leyyo.grpc.GrpcClientTimeoutError',
})
export class GrpcClientTimeoutError extends GatewayTimeoutError {}
