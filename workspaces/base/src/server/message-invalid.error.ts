import { BadRequestError, ErrorDef } from '@leyyo/core';

/**
 * A request broke the protovalidate rules of its message (`buf.validate` in the `.proto`); the
 * call is answered `INVALID_ARGUMENT`. Its params name the fields and the rules, never the values.
 */
@ErrorDef({
  message: 'The request breaks the rules of {{message}}',
  group: 'validation',
  fqn: 'leyyo.grpc.MessageInvalidError',
})
export class MessageInvalidError extends BadRequestError {}
