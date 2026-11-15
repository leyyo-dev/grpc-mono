import { BadRequestError, ErrorDef } from '@leyyo/core';

/**
 * A date field of a code-first contract holds no valid date (`new Date('x')`, a text that is no
 * date), so it has no `google.protobuf.Timestamp`. Its params name the field, never the value.
 */
@ErrorDef({
  message: 'The field {{field}} of {{message}} is not a valid date',
  fqn: 'leyyo.grpc.TimestampInvalidError',
})
export class TimestampInvalidError extends BadRequestError {}
