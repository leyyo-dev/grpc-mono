import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';

/** The call passed its deadline before an answer came. */
@ErrorDef(FQN, {
  message: '{{path}} at {{target}} did not answer within {{timeoutMs}} ms',
})
export class GrpcClientTimeoutError extends GatewayTimeoutError {}
