import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * An integer field (`int32`, `int64`, ...) of a code-first contract holds no whole number (`1.5`,
 * `NaN`, a text that is no number), so it has no protobuf integer. Its params name the field, never
 * the value.
 */
@ErrorDef(FQN, {
  message: 'The field {{field}} of {{messageType}} is not a valid integer',
})
export class IntegerInvalidError extends BadRequestError {}
