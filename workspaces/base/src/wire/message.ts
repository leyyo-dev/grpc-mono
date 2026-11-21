import {
  create,
  ScalarType,
  type DescField,
  type DescMessage,
  type Message,
} from '@bufbuild/protobuf';
import { isWrapperDesc } from '@bufbuild/protobuf/wkt';

/** Scalars that are bigints in protobuf-es, unless the field asks for strings (`jstype`). */
const LONG = new Set<ScalarType>([
  ScalarType.INT64,
  ScalarType.UINT64,
  ScalarType.FIXED64,
  ScalarType.SFIXED64,
  ScalarType.SINT64,
]);

type Plain = Readonly<Record<string, unknown>>;

/** A plain object, not a list. */
function isPlain(value: unknown): value is Plain {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Makes a message of `schema` again from the plain data a handler's answer became
 * (`compileHandler` serializes it for every transport): bigints were turned into strings and
 * bytes into objects of their indexes. Fields that are not in the schema are left out.
 */
export interface MessageTool {
  /** The message of `schema` that `plain` was made of. */
  restore(schema: DescMessage, plain: unknown): Message;
}

class MessageToolImpl implements MessageTool {
  restore(schema: DescMessage, plain: unknown): Message {
    return create(schema, this._init(schema, plain));
  }

  private _init(schema: DescMessage, plain: unknown): Record<string, unknown> {
    const init: Record<string, unknown> = {};
    if (!isPlain(plain)) {
      return init;
    }
    for (const field of schema.fields) {
      const value = plain[field.localName];
      if (field.oneof === undefined && value !== undefined && value !== null) {
        init[field.localName] = this._field(field, value);
      }
    }
    for (const oneof of schema.oneofs) {
      const chosen = plain[oneof.localName];
      if (!isPlain(chosen) || typeof chosen['case'] !== 'string') {
        continue;
      }
      const field = oneof.fields.find((f) => f.localName === chosen['case']);
      if (field !== undefined) {
        init[oneof.localName] = {
          case: field.localName,
          value: this._field(field, chosen['value']),
        };
      }
    }
    return init;
  }

  private _field(field: DescField, value: unknown): unknown {
    switch (field.fieldKind) {
      case 'scalar':
        return this._scalar(field.scalar, field.longAsString, value);
      case 'enum':
        return value;
      case 'message':
        return this._message(field.message, value);
      case 'list':
        return (Array.isArray(value) ? value : []).map((item: unknown) =>
          field.listKind === 'message'
            ? this._message(field.message, item)
            : field.listKind === 'scalar'
              ? this._scalar(field.scalar, field.longAsString, item)
              : item,
        );
      case 'map':
        return Object.fromEntries(
          Object.entries(isPlain(value) ? value : {}).map(([key, item]) => [
            key,
            field.mapKind === 'message'
              ? this._message(field.message, item)
              : field.mapKind === 'scalar'
                ? this._scalar(field.scalar, false, item)
                : item,
          ]),
        );
    }
  }

  /** A message, or the value of a wrapper (`google.protobuf.Int64Value`), which is unboxed. */
  private _message(schema: DescMessage, value: unknown): unknown {
    if (isWrapperDesc(schema)) {
      const [inner] = schema.fields;
      return this._scalar(inner.scalar, false, value);
    }
    return this.restore(schema, value);
  }

  private _scalar(type: ScalarType, isLongAsString: boolean, value: unknown): unknown {
    if (LONG.has(type) && !isLongAsString && typeof value === 'string') {
      return BigInt(value);
    }
    if (type === ScalarType.BYTES && isPlain(value)) {
      return Uint8Array.from(Object.values(value) as number[]);
    }
    return value;
  }
}

/** Makes messages again from the plain answers of handlers: `messageTool.restore(schema, body)`. */
export const messageTool: MessageTool = new MessageToolImpl();
