import { BaseError, ErrorDef } from '@leyyo/core';

/** The caller canceled the call through its signal; not a failure. */
@ErrorDef({
  message: '{{path}} at {{target}} was canceled',
  fqn: 'leyyo.grpc.GrpcClientCanceledError',
})
export class GrpcClientCanceledError extends BaseError {}
