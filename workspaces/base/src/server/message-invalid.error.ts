import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A request broke the protovalidate rules of its message (`buf.validate` in the `.proto`); the
 * call is answered `INVALID_ARGUMENT`. Its params name the fields and the rules, never the values.
 */
@ErrorDef(FQN, {
  message: 'The request breaks the rules of {{messageType}}',
  group: 'validation',
})
export class MessageInvalidError extends BadRequestError {}
