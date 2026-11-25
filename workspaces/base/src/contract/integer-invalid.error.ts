import { BadRequestError, ErrorDef } from '@leyyo/core';

/**
 * An integer field (`int32`, `int64`, ...) of a code-first contract holds no whole number (`1.5`,
 * `NaN`, a text that is no number), so it has no protobuf integer. Its params name the field, never
 * the value.
 */
@ErrorDef({
  message: 'The field {{field}} of {{message}} is not a valid integer',
  fqn: 'leyyo.grpc.IntegerInvalidError',
})
export class IntegerInvalidError extends BadRequestError {}
