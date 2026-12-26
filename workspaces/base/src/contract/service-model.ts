import { MethodOptions_IdempotencyLevel as Level } from '@bufbuild/protobuf/wkt';
import {
  ScalarType,
  type DescEnum,
  type DescField,
  type DescMessage,
  type DescService,
} from '@bufbuild/protobuf';
import {
  EMPTY,
  TIMESTAMP,
  type ProtoFieldModel,
  type ProtoFileModel,
  type ProtoType,
} from './proto-builder.ts';

/** The 64-bit integers: bigints in protobuf-es, `integer` numbers in a DTO. */
const LONG = new Set<ScalarType>([
  ScalarType.INT64,
  ScalarType.UINT64,
  ScalarType.FIXED64,
  ScalarType.SFIXED64,
  ScalarType.SINT64,
]);

/** What a field's value is, read from its descriptor. */
interface FieldKind {
  readonly type: ProtoType;
  readonly value: ProtoFieldModel['value'];
}

/**
 * The model of a service generated from another `.proto` (protobuf-es), for a contract bound to
 * it (`@GrpcApi(name, { service })`): the same model a code-first contract builds, read from the
 * descriptor, so its messages become DTO data and back the same way.
 */
export interface ServiceModel {
  /** The model of the service and of every message and enum its methods reach. */
  of(service: DescService): ProtoFileModel;
  /**
   * The literal of an enum value as a DTO holds it: the name without the enum's prefix, in
   * kebab-case (`ORDER_STATUS_PAID` of `OrderStatus` is `paid`). `leyyo generate grpc-api
   * --from-proto` writes the literals the same way.
   */
  literalOf(enumName: string, valueName: string): string;
}

class ServiceModelImpl implements ServiceModel {
  of(service: DescService): ProtoFileModel {
    const messages = new Map<string, DescMessage>();
    const enums = new Map<string, DescEnum>();
    const visit = (message: DescMessage): void => {
      if (messages.has(message.typeName) || message.typeName.startsWith('google.protobuf.')) {
        return;
      }
      messages.set(message.typeName, message);
      for (const field of message.fields) {
        if (field.enum !== undefined) {
          enums.set(field.enum.typeName, field.enum);
        }
        if (field.message !== undefined) {
          visit(field.message);
        }
      }
    };
    for (const method of service.methods) {
      visit(method.input);
      visit(method.output);
    }
    return {
      path: service.file.proto.name,
      package: service.file.proto.package,
      service: {
        name: service.name,
        methods: service.methods.map((m) => ({
          name: m.name,
          input: m.input.typeName === EMPTY ? EMPTY : m.input.typeName,
          output: m.output.typeName === EMPTY ? EMPTY : m.output.typeName,
          stream:
            m.methodKind === 'bidi_streaming'
              ? 'bidi'
              : m.methodKind === 'server_streaming'
                ? 'server'
                : m.methodKind === 'client_streaming'
                  ? 'client'
                  : 'none',
          idempotency:
            m.idempotency === Level.NO_SIDE_EFFECTS
              ? 'no-side-effects'
              : m.idempotency === Level.IDEMPOTENT
                ? 'idempotent'
                : undefined,
        })),
      },
      imports: [],
      messages: [...messages.values()].map((message) => ({
        name: message.typeName,
        fields: message.fields.map((field) => this._field(field)),
        reserved: [],
      })),
      enums: [...enums.values()].map((e) => ({
        name: e.typeName,
        values: e.values
          .filter((v) => v.number !== 0)
          .map((v) => ({
            name: v.name,
            number: v.number,
            literal: this.literalOf(e.name, v.name),
          })),
        reserved: [],
      })),
      numbers: { messages: {}, enums: {} },
    };
  }

  literalOf(enumName: string, valueName: string): string {
    const prefix = `${enumName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}_`;
    const bare = valueName.startsWith(prefix) ? valueName.slice(prefix.length) : valueName;
    return bare.toLowerCase().replace(/_/g, '-');
  }

  private _field(field: DescField): ProtoFieldModel {
    const kind = this._kindOf(field);
    return {
      name: field.name,
      local: field.localName,
      number: field.number,
      label:
        field.fieldKind === 'list'
          ? 'repeated'
          : field.fieldKind === 'map'
            ? 'map'
            : field.proto.proto3Optional
              ? 'optional'
              : 'single',
      type: kind.type,
      value: kind.value,
      // proto3 `optional` is a synthetic oneof of one field; it is no oneof of the DTO.
      ...(field.oneof === undefined || field.proto.proto3Optional
        ? {}
        : { oneof: field.oneof.localName }),
    };
  }

  /** The type and the conversion of a field, of its items for a list or a map. */
  private _kindOf(field: DescField): FieldKind {
    if (field.enum !== undefined) {
      return { type: { kind: 'enum', name: field.enum.typeName }, value: 'plain' };
    }
    if (field.message !== undefined) {
      const name = field.message.typeName;
      return { type: { kind: 'message', name }, value: name === TIMESTAMP ? 'date' : 'plain' };
    }
    const { scalar } = field;
    if (LONG.has(scalar)) {
      // int64, uint64, sint64, fixed64 and sfixed64: a number while it is safe, else its decimal
      // string; never a number that lost digits above 2^53.
      return { type: { kind: 'scalar', scalar: 'int64' }, value: 'integer' };
    }
    if (scalar === ScalarType.STRING) {
      return { type: { kind: 'scalar', scalar: 'string' }, value: 'plain' };
    }
    if (scalar === ScalarType.BOOL) {
      return { type: { kind: 'scalar', scalar: 'bool' }, value: 'plain' };
    }
    // 32-bit integers and floats are numbers on both sides; bytes stay bytes.
    return { type: { kind: 'scalar', scalar: 'double' }, value: 'plain' };
  }
}

/** The model of a service generated from another `.proto`. */
export const serviceModel: ServiceModel = new ServiceModelImpl();
