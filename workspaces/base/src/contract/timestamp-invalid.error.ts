import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * A date field of a code-first contract holds no valid date (`new Date('x')`, a text that is no
 * date), so it has no `google.protobuf.Timestamp`. Its params name the field, never the value.
 */
@ErrorDef(FQN, {
  message: 'The field {{field}} of {{messageType}} is not a valid date',
})
export class TimestampInvalidError extends BadRequestError {}
