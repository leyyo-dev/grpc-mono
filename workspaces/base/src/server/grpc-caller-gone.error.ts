import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The client cancelled the call or its connection was lost before the answer: the reason of the
 * handler's `ctx.signal`, which its outgoing calls take. It is never sent, nobody waits for it.
 */
@ErrorDef(FQN, {
  message: 'The client left the call before the answer',
})
export class GrpcCallerGoneError extends BadRequestError {}
