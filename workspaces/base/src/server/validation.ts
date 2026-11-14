import { BadRequestError, ErrorDef, setupError } from '@leyyo/core';
import type { DescMessage, Message } from '@bufbuild/protobuf';
import { pathToString } from '@bufbuild/protobuf/reflect';
import type { Validator } from '@bufbuild/protovalidate';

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

/** One broken rule: the path of the field and the id of the rule. */
export interface MessageViolation {
  /** `sku`, `lines[0].quantity`. */
  readonly field: string;
  /** `string.min_len`, `int32.gt`, or the id of a CEL rule. */
  readonly rule: string;
}

/** Checks the requests of proto-first services against their protovalidate rules. */
export interface GrpcValidation {
  /**
   * Checks a request; a message without rules always passes. protovalidate (with its CEL and RE2
   * engines) is loaded with the first request, never when the package is imported.
   * @throws {MessageInvalidError} when it breaks a rule.
   * @throws {DeveloperError} `leyyo.grpc.invalid-rules` when a rule cannot be compiled.
   */
  check(schema: DescMessage, message: Message): Promise<void>;
}

class GrpcValidationImpl implements GrpcValidation {
  private _validator: Promise<Validator> | undefined;

  async check(schema: DescMessage, message: Message): Promise<void> {
    this._validator ??= import('@bufbuild/protovalidate').then((m) => m.createValidator());
    const result = (await this._validator).validate(schema, message);
    switch (result.kind) {
      case 'valid':
        return;
      case 'invalid': {
        const violations: MessageViolation[] = result.violations.map((v) => ({
          field: pathToString(v.field),
          rule: v.ruleId,
        }));
        throw new MessageInvalidError({ message: schema.typeName, violations });
      }
      case 'error':
        throw setupError(
          'leyyo.grpc.invalid-rules',
          `The protovalidate rules of ${schema.typeName} cannot be used: ${result.error.message}`,
          {
            message: schema.typeName,
            hint: 'The buf.validate options of the .proto are compiled when the first request comes; a rule that does not compile (a wrong CEL expression, a rule of another type) cannot check anything.',
            fix: `Fix the buf.validate options of ${schema.typeName} in its .proto and generate the code again (buf lint checks them too).`,
          },
        );
    }
  }
}

/** Checks the requests of proto-first services against their protovalidate rules. */
export const grpcValidation: GrpcValidation = new GrpcValidationImpl();
