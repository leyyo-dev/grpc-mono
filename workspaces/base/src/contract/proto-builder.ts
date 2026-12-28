import {
  type AnyClass,
  classOfNode,
  fieldsOf,
  formatType,
  genericsOf,
  registry,
  resolveType,
  setupError,
  substituteType,
  type TypeNode,
} from '@leyyo/core';
import {
  type GrpcRpc,
  grpcApiOf,
  rpcsOf,
  type RpcIdempotency,
  type RpcStream,
} from './grpc-api.ts';
import { ProtoNumbering, type ProtoNumbers } from './proto-numbers.ts';

/** A scalar of the `.proto`. */
export type ProtoScalar = 'string' | 'double' | 'int64' | 'bool';

/** What a field holds: a scalar, a message (a DTO or a well-known type) or an enum. */
export type ProtoType =
  | { readonly kind: 'scalar'; readonly scalar: ProtoScalar }
  | { readonly kind: 'message'; readonly name: string }
  | { readonly kind: 'enum'; readonly name: string };

/**
 * How a value of the DTO becomes the value of the message, and back. `integer` is a 64-bit integer
 * of a `leyyo.core.Integer` field (and of every 64-bit field of a bound `.proto`): a number while
 * it is a safe integer, else its decimal string, so no digit is lost (the plain form of a bigint,
 * as `serialize` makes it); both are read back. `bigint` keeps the bigint as it is.
 */
type ProtoValue = 'plain' | 'integer' | 'bigint' | 'date';

/** A field of a message. */
export interface ProtoFieldModel {
  /** The name in the `.proto`, snake_case: `order_id`. */
  readonly name: string;
  /** The name in the DTO and in protobuf-es: `orderId`. */
  readonly local: string;
  readonly number: number;
  /** `optional` for `T | undefined`; `map` is `map<string, type>`. */
  readonly label: 'single' | 'optional' | 'repeated' | 'map';
  readonly type: ProtoType;
  readonly value: ProtoValue;
  /** Its comment: `@Description` of leyyo/doc-mono on the DTO field. */
  readonly comment?: string;
  /**
   * The `oneof` it belongs to, by its name in protobuf-es (`payment`): in a DTO each member is an
   * optional field of its own; only the services of another `.proto` have them.
   */
  readonly oneof?: string;
}

/** A message, made of a DTO. */
export interface ProtoMessageModel {
  readonly name: string;
  /** Its comment: `@Description` of the DTO class. */
  readonly comment?: string;
  readonly fields: readonly ProtoFieldModel[];
  readonly reserved: readonly number[];
}

/** An enum, made of a literal or an enum of the core. */
interface ProtoEnumModel {
  readonly name: string;
  /** Its values, from 1; 0 is `{NAME}_UNSPECIFIED`, which no DTO value has. */
  readonly values: readonly {
    readonly name: string;
    readonly number: number;
    readonly literal: string | number;
  }[];
  readonly reserved: readonly number[];
}

/** A method of the service. */
interface ProtoMethodModel {
  readonly name: string;
  /** Its comment: `@Summary` or `@Description` of the contract method. */
  readonly comment?: string;
  /** The message names, `google.protobuf.Empty` without a type. */
  readonly input: string;
  readonly output: string;
  readonly stream: RpcStream;
  readonly idempotency: RpcIdempotency | undefined;
}

/** The `.proto` of a code-first contract, as a model both the printer and the descriptor read. */
export interface ProtoFileModel {
  /** `orders/v1/order_service.proto`. */
  readonly path: string;
  /** `orders.v1`. */
  readonly package: string;
  readonly service: {
    readonly name: string;
    /** Its comment: `@Description` of the contract class. */
    readonly comment?: string;
    readonly methods: readonly ProtoMethodModel[];
  };
  readonly imports: readonly string[];
  readonly messages: readonly ProtoMessageModel[];
  readonly enums: readonly ProtoEnumModel[];
  /** The numbers after this build: the given ones kept, new ones added, removed ones reserved. */
  readonly numbers: ProtoNumbers;
}

/** The well-known message of a `date` field. */
export const TIMESTAMP = 'google.protobuf.Timestamp';
/** The well-known message of a method without an input or an output. */
export const EMPTY = 'google.protobuf.Empty';
const IMPORTS = {
  [TIMESTAMP]: 'google/protobuf/timestamp.proto',
  [EMPTY]: 'google/protobuf/empty.proto',
} as const;

/**
 * The text a doc decorator of leyyo/doc-mono gives a class or a member (`@Summary`,
 * `@Description`), read by its FQN so this package does not depend on it.
 */
function docText(
  cls: AnyClass,
  member: string | undefined,
  ...fqns: readonly string[]
): string | undefined {
  for (const fqn of fqns) {
    const entry = registry.decoratorsOf(cls).find((e) => e.def.fqn === fqn && e.member === member);
    if (typeof entry?.options === 'string' && entry.options.trim() !== '') {
      return entry.options.trim();
    }
  }
  return undefined;
}

const SUMMARY = 'leyyo.doc.Summary';

/** `{ comment }` when there is one. */
function withComment(comment: string | undefined): { readonly comment?: string } {
  return comment === undefined ? {} : { comment };
}
const DESCRIPTION = 'leyyo.doc.Description';

/** `orderId` → `order_id`, `OrderStatus` → `ORDER_STATUS` with `isUpper`. */
function snake(name: string, isUpper = false): string {
  const out = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return isUpper ? out.toUpperCase() : out.toLowerCase();
}

/** `order-status` → `OrderStatus`. */
function pascal(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter((p) => p !== '')
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
}

/** The pieces of one field type: its proto type, whether it repeats or maps, how it converts. */
interface Resolved {
  readonly type: ProtoType;
  readonly value: ProtoValue;
  readonly label: 'single' | 'repeated' | 'map';
}

/** Builds the model of the `.proto` of one contract; one builder per build. */
class ProtoFileBuilder {
  private readonly _messages = new Map<string, ProtoMessageModel>();
  private readonly _classes = new Map<AnyClass, string>();
  private readonly _enums = new Map<string, ProtoEnumModel>();
  private readonly _imports = new Set<string>();
  private readonly _numbering: ProtoNumbering;
  private readonly _contract: string;

  constructor(contract: string, numbers: ProtoNumbers | undefined) {
    this._contract = contract;
    this._numbering = new ProtoNumbering(numbers);
  }

  build(cls: AnyClass, name: string): ProtoFileModel {
    const parts = name.split('.');
    const service = parts.pop() ?? name;
    const pkg = parts.join('.');
    const methods = rpcsOf(cls).map((rpc) => ({
      name: rpc.name,
      ...withComment(docText(cls, rpc.member, SUMMARY, DESCRIPTION)),
      input: this._io(this._inputOf(cls, rpc), `${cls.name}.${rpc.member}`),
      output: this._io(rpc.output, `${cls.name}.${rpc.member}`),
      stream: rpc.stream,
      idempotency: rpc.idempotency,
    }));
    if (methods.length === 0) {
      throw setupError('leyyo.grpc.contract.no-methods', `${cls.name} has no @Rpc methods`, {
        target: cls.name,
        hint: 'A gRPC service is its methods; a contract without @Rpc methods has nothing to serve or to write into the .proto.',
        fix: `Mark the methods of ${cls.name} with @Rpc(), each typed by its parameter and return type (leyyo extract) or by @Input and @Output.`,
      });
    }
    return {
      path: `${parts.join('/')}/${snake(service)}.proto`,
      package: pkg,
      service: { name: service, ...withComment(docText(cls, undefined, DESCRIPTION)), methods },
      imports: [...this._imports].sort(),
      messages: [...this._messages.values()],
      enums: [...this._enums.values()],
      numbers: this._numbering.taken,
    };
  }

  /**
   * The input of a method. A method with a parameter and no known type (no `@Input` and no record
   * of `leyyo extract`) is refused: it would become `Empty` in the .proto and drop what callers send.
   */
  private _inputOf(cls: AnyClass, rpc: GrpcRpc): TypeNode | undefined {
    const input = rpc.input;
    const method = (cls.prototype as Record<string, unknown>)[rpc.member];
    if (input === undefined && typeof method === 'function' && method.length > 0) {
      throw setupError(
        'leyyo.grpc.contract.untyped-input',
        `${cls.name}.${rpc.member} of ${this._contract} takes an input of no known type`,
        {
          contract: this._contract,
          method: `${cls.name}.${rpc.member}`,
          hint: 'The message of a method comes from @Input, else from the type of its parameter as leyyo extract records it in types.json; neither is there.',
          fix: `Run leyyo extract in the package of ${cls.name} and ship src/assets/leyyo/types.json, or give the method @Input(...).`,
        },
      );
    }
    return input;
  }

  /** The message of an input or output: its DTO, or `Empty` without one. */
  private _io(node: TypeNode | undefined, where: string): string {
    if (node === undefined || (node.kind === 'ref' && node.name === 'undefined')) {
      this._imports.add(IMPORTS[EMPTY]);
      return EMPTY;
    }
    const cls = node.kind === 'ref' ? classOfNode(node) : undefined;
    if (cls === undefined) {
      throw this._unsupported(where, node, 'an input or output of a gRPC method is a DTO class');
    }
    return this._message(cls);
  }

  /** The message of a DTO class, built once. */
  private _message(cls: AnyClass): string {
    const known = this._classes.get(cls);
    if (known !== undefined) {
      return known;
    }
    const name = cls.name;
    if ([...this._classes.values()].includes(name)) {
      throw setupError(
        'leyyo.grpc.contract.duplicate-message',
        `Two DTOs of ${this._contract} are named ${name}`,
        {
          contract: this._contract,
          message: name,
          hint: 'A DTO becomes a message of the .proto under its class name; two classes of one name would be one message.',
          fix: `Rename one of the two ${name} classes.`,
        },
      );
    }
    this._classes.set(cls, name);
    const { params } = genericsOf(cls);
    if (params.length > 0) {
      throw this._unsupported(
        name,
        { kind: 'ref', name, args: [] },
        'a DTO of a gRPC contract is not generic',
      );
    }
    const specs = fieldsOf(cls);
    const numbers = this._numbering.fields(
      name,
      specs.map((s) => s.name),
    );
    const fields = specs.map((spec): ProtoFieldModel => {
      const where = `${name}.${spec.name}`;
      const node = substituteType(spec.node, new Map());
      const isOptional =
        node.kind === 'union' && node.items.some((i) => i.kind === 'ref' && i.name === 'undefined');
      const resolved = this._resolve(node, where, `${name}${pascal(spec.name)}`);
      return {
        name: snake(spec.name),
        local: spec.name,
        number: numbers[spec.name] ?? 0,
        label: isOptional && resolved.label === 'single' ? 'optional' : resolved.label,
        type: resolved.type,
        value: resolved.value,
        ...withComment(docText(cls, spec.name, DESCRIPTION)),
      };
    });
    this._messages.set(name, {
      name,
      ...withComment(docText(cls, undefined, DESCRIPTION)),
      fields,
      reserved: this._numbering.reservedOf('message', name),
    });
    return name;
  }

  /** The proto of a field type; `inlineEnum` names an enum written in the field itself. */
  private _resolve(node: TypeNode, where: string, inlineEnum: string): Resolved {
    switch (node.kind) {
      case 'union': {
        const items = node.items.filter((i) => !(i.kind === 'ref' && i.name === 'undefined'));
        const [only] = items;
        if (items.length === 1 && only !== undefined) {
          return this._resolve(only, where, inlineEnum);
        }
        if (
          items.length > 0 &&
          items.every((i) => i.kind === 'literal' && typeof i.value === 'string')
        ) {
          const values = items.map((i) => (i.kind === 'literal' ? String(i.value) : ''));
          return { type: this._enum(inlineEnum, values), value: 'plain', label: 'single' };
        }
        throw this._unsupported(
          where,
          node,
          'a union is one type with undefined, or string literals',
        );
      }
      case 'array':
        return this._repeated(this._resolve(node.item, where, inlineEnum), where, node);
      case 'ref':
        return this._ref(node, where, inlineEnum);
      case 'literal':
        if (typeof node.value === 'string') {
          return { type: this._enum(inlineEnum, [node.value]), value: 'plain', label: 'single' };
        }
        throw this._unsupported(where, node, 'a literal of a field is a string');
      case 'tuple':
      case 'intersection':
        throw this._unsupported(where, node, 'tuples and intersections have no form in a .proto');
    }
  }

  private _ref(
    node: Extract<TypeNode, { kind: 'ref' }>,
    where: string,
    inlineEnum: string,
  ): Resolved {
    const scalar = (s: ProtoScalar, value: ProtoValue = 'plain'): Resolved => ({
      type: { kind: 'scalar', scalar: s },
      value,
      label: 'single',
    });
    switch (node.name) {
      case 'leyyo.core.PlainText':
      case 'string':
        return scalar('string');
      case 'number':
        return scalar('double');
      case 'leyyo.core.Integer':
        return scalar('int64', 'integer');
      case 'bigint':
        return scalar('int64', 'bigint');
      case 'boolean':
        return scalar('bool');
      case 'date':
        this._imports.add(IMPORTS[TIMESTAMP]);
        return { type: { kind: 'message', name: TIMESTAMP }, value: 'date', label: 'single' };
      case 'Array':
      case 'List':
      case 'Set': {
        const [item] = node.args;
        if (item === undefined) {
          throw this._unsupported(where, node, 'a list names the type of its items');
        }
        return this._repeated(this._resolve(item, where, inlineEnum), where, node);
      }
      case 'Map':
      case 'Record': {
        const [key, item] = node.args;
        if (
          key === undefined ||
          item === undefined ||
          !(key.kind === 'ref' && ['leyyo.core.PlainText', 'string'].includes(key.name))
        ) {
          throw this._unsupported(where, node, 'a map has text keys');
        }
        const value = this._resolve(item, where, inlineEnum);
        if (value.label !== 'single') {
          throw this._unsupported(where, node, 'the values of a map are not lists or maps');
        }
        return { ...value, label: 'map' };
      }
    }
    const cls = classOfNode(node);
    if (cls !== undefined) {
      return {
        type: { kind: 'message', name: this._message(cls) },
        value: 'plain',
        label: 'single',
      };
    }
    const choices = this._choicesOf(node);
    if (choices !== undefined) {
      const name = pascal(node.name.split('.').pop() ?? node.name);
      return { type: this._enum(name, choices), value: 'plain', label: 'single' };
    }
    throw this._unsupported(
      where,
      node,
      'the field types of a gRPC contract are text, number, integer, bigint, boolean, date, DTOs, literals, lists and maps',
    );
  }

  private _repeated(item: Resolved, where: string, node: TypeNode): Resolved {
    if (item.label !== 'single') {
      throw this._unsupported(
        where,
        node,
        'a list of lists or maps has no form in a .proto; wrap the inner one in a DTO',
      );
    }
    return { ...item, label: 'repeated' };
  }

  /** The values of a literal or an enum of the core, when the type is one. */
  private _choicesOf(
    node: Extract<TypeNode, { kind: 'ref' }>,
  ): readonly (string | number)[] | undefined {
    try {
      const schema = resolveType(node.name).properties?.['json-schema']?.(node.args, {
        direction: 'output',
      });
      const values = schema?.['enum'];
      return Array.isArray(values) ? (values as (string | number)[]) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The enum of these values, built once by name. */
  private _enum(name: string, literals: readonly (string | number)[]): ProtoType {
    if (!this._enums.has(name)) {
      const prefix = snake(name, true);
      const keyOf = (literal: string | number): string =>
        `${prefix}_${snake(String(literal), true)}`;
      const numbers = this._numbering.values(name, literals.map(keyOf));
      this._enums.set(name, {
        name,
        values: literals.map((literal) => ({
          name: keyOf(literal),
          number: numbers[keyOf(literal)] ?? 0,
          literal,
        })),
        reserved: this._numbering.reservedOf('enum', name),
      });
    }
    return { kind: 'enum', name };
  }

  private _unsupported(where: string, node: TypeNode, rule: string): Error {
    return setupError(
      'leyyo.grpc.contract.unsupported-type',
      `${where} of ${this._contract} has the type ${formatType(node)}, which has no form in the .proto: ${rule}`,
      {
        contract: this._contract,
        field: where,
        type: formatType(node),
        hint: `A code-first contract becomes a .proto; ${rule}.`,
        fix: `Give ${where} a type the .proto has: text, number, integer, bigint, boolean, date, a DTO, a literal, List<...> or Map<text, ...>.`,
      },
    );
  }
}

/** Builds the `.proto` model of code-first gRPC contracts. */
export interface ProtoBuilder {
  /**
   * The model of the `.proto` of a contract (a class with `@GrpcApi`), its numbers taken from
   * `numbers` (the generated file), else from the contract's `@GrpcApi` options.
   * @throws {DeveloperError} `leyyo.grpc.contract.not-a-contract`, `.no-methods`,
   * `.unsupported-type`, `.duplicate-message`, `.untyped-input`.
   */
  build(cls: AnyClass, numbers?: ProtoNumbers): ProtoFileModel;
}

class ProtoBuilderImpl implements ProtoBuilder {
  build(cls: AnyClass, numbers?: ProtoNumbers): ProtoFileModel {
    const api = grpcApiOf(cls);
    if (api === undefined) {
      throw setupError('leyyo.grpc.contract.not-a-contract', `${cls.name} has no @GrpcApi`, {
        target: cls.name,
        hint: 'A .proto is made of a gRPC contract: a class with @GrpcApi and its @Rpc methods.',
        fix: `Mark the contract: @GrpcApi('orders.v1.OrderService', { numbers: orderServiceNumbers }) class ${cls.name} { ... }.`,
      });
    }
    return new ProtoFileBuilder(api.name, numbers ?? api.numbers).build(cls, api.name);
  }
}

/** Builds the `.proto` model of code-first gRPC contracts. */
export const protoBuilder: ProtoBuilder = new ProtoBuilderImpl();
