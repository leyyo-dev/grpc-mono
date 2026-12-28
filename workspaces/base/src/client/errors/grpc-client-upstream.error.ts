import { BadGatewayError, ErrorDef } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';

/**
 * The remote service answered an error that is not passed on to this service's caller: an
 * `UNAUTHENTICATED` or `PERMISSION_DENIED` (the remote refused this service, not the caller;
 * `shouldPassAuthErrors` passes it). `status` holds the HTTP status of the remote's gRPC status,
 * its message and the error it named go to `sensitive`. Asking again gives the same answer: it is
 * not a failure to try again.
 */
@ErrorDef(FQN, {
  message: '{{path}} at {{target}} answered an error that is not passed on',
})
export class GrpcClientUpstreamError extends BadGatewayError {}
