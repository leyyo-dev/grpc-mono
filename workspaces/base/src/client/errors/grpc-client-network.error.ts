import { BadGatewayError, ErrorDef } from '@leyyo/core';

/** The server could not be reached, or the connection broke before an answer. */
@ErrorDef({
  message: '{{path}} could not reach {{target}}',
  fqn: 'leyyo.grpc.GrpcClientNetworkError',
})
export class GrpcClientNetworkError extends BadGatewayError {}
