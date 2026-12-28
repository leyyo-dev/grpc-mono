import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../../leyyo/namespace.ts';

/** The caller canceled the call through its signal; not a failure. */
@ErrorDef(FQN, {
  message: '{{path}} at {{target}} was canceled',
})
export class GrpcClientCanceledError extends BaseError {}
