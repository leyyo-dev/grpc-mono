import { type AnyClass, setupError } from '@leyyo/core';
import {
  create,
  createFileRegistry,
  type DescMessage,
  type DescService,
  type Message,
  type MessageInitShape,
} from '@bufbuild/protobuf';
import type { DescriptorProtoSchema, FieldDescriptorProtoSchema } from '@bufbuild/protobuf/wkt';
import {
  FieldDescriptorProto_Label as Label,
  FieldDescriptorProto_Type as FieldType,
  FileDescriptorProtoSchema,
  MethodOptions_IdempotencyLevel as Level,
  file_google_protobuf_empty,
  file_google_protobuf_timestamp,
  type Timestamp,
} from '@bufbuild/protobuf/wkt';
import { grpcApiOf, type RpcIdempotency } from './grpc-api.ts';
import {
  EMPTY,
  protoBuilder,
  TIMESTAMP,
  type ProtoFieldModel,
  type ProtoFileModel,
  type ProtoMessageModel,
  type ProtoScalar,
  type ProtoType,
} from './proto-builder.ts';
import type { ProtoNumbers } from './proto-numbers.ts';
import { protoPrinter } from './proto-printer.ts';
import { serviceModel } from './service-model.ts';
import { IntegerInvalidError } from './integer-invalid.error.ts';
import { TimestampInvalidError } from './timestamp-invalid.error.ts';

/** The files of a code-first contract, written by the test of its package. */
export interface GrpcProtoFiles {
  /** The `.proto`, below the `proto/` folder: `orders/v1/order_service.proto`. */
  readonly protoPath: string;
  readonly proto: string;
  /** The module of the numbers, below `src/gen/`: `order-service.numbers.ts`. */
  readonly numbersPath: string;
  readonly numbers: string;
  /** The name of the exported numbers: `orderServiceNumbers`. */
  readonly numbersName: string;
}

/** A contract served or called: its service and how its messages become DTO data and back. */
export interface GrpcContractView {
  readonly service: DescService;
  /** Whether it stands for the service of another `.proto` (`@GrpcApi(name, { service })`). */
  readonly isBound: boolean;
  /** The plain data of a DTO of a message: bigints, timestamps and enum numbers made back. */
  toPlain(message: Message): Record<string, unknown>;
  /** The message of the plain data a handler's answer became (`serialize`). */
  fromPlain(schema: DescMessage, plain: unknown): Message;
}

/**
 * Code-first gRPC: the `.proto` of a contract class, and its service at run time.
 * @see Protocol Buffers (proto3)
 */
export interface GrpcContract {
  /**
   * The files of a contract, its numbers taken from `numbers` (the generated module the package
   * has, when it has it): what the test of the package compares with its files.
   */
  files(cls: AnyClass, numbers?: ProtoNumbers): GrpcProtoFiles;
  /**
   * The service of a contract at run time, with its numbers of `@GrpcApi`; built once.
   * @throws {DeveloperError} `leyyo.grpc.contract.no-numbers` without them, and the errors of
   * the builder.
   */
  viewOf(cls: AnyClass): GrpcContractView;
  /** The view a service was built for, when it is the service of a code-first contract. */
  findView(service: DescService): GrpcContractView | undefined;
}

type DescriptorInit = MessageInitShape<typeof DescriptorProtoSchema>;
type FieldInit = MessageInitShape<typeof FieldDescriptorProtoSchema>;

const SCALARS: Readonly<Record<ProtoScalar, FieldType>> = {
  string: FieldType.STRING,
  double: FieldType.DOUBLE,
  int64: FieldType.INT64,
  bool: FieldType.BOOL,
};

const LEVELS: Readonly<Record<RpcIdempotency, Level>> = {
  'no-side-effects': Level.NO_SIDE_EFFECTS,
  idempotent: Level.IDEMPOTENT,
};

type Plain = Record<string, unknown>;

const isPlain = (value: unknown): value is Plain =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The view of one contract: its model, its descriptor and the conversions. */
class ContractView implements GrpcContractView {
  readonly service: DescService;
  readonly isBound: boolean;
  private readonly _model: ProtoFileModel;
  private readonly _messages: Map<string, ProtoMessageModel>;
  private readonly _enums: Map<string, ProtoFileModel['enums'][number]>;

  constructor(model: ProtoFileModel, bound?: DescService) {
    this._model = model;
    this._messages = new Map(model.messages.map((m) => [this._fullName(m.name), m]));
    this._enums = new Map(model.enums.map((e) => [this._fullName(e.name), e]));
    this.isBound = bound !== undefined;
    if (bound !== undefined) {
      // A contract bound to a service generated from another .proto: its descriptor as it is.
      this.service = bound;
      return;
    }
    const file = create(FileDescriptorProtoSchema, {
      name: model.path,
      package: model.package,
      dependency: [...model.imports],
      syntax: 'proto3',
      messageType: model.messages.map((m) => this._descriptor(m)),
      enumType: model.enums.map((e) => ({
        name: e.name,
        value: [
          {
            name: `${e.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}_UNSPECIFIED`,
            number: 0,
          },
          ...e.values.map((v) => ({ name: v.name, number: v.number })),
        ],
        reservedRange: e.reserved.map((n) => ({ start: n, end: n })),
      })),
      service: [
        {
          name: model.service.name,
          method: model.service.methods.map((m) => ({
            name: m.name,
            inputType: this._full(m.input),
            outputType: this._full(m.output),
            clientStreaming: m.stream === 'client' || m.stream === 'bidi',
            serverStreaming: m.stream === 'server' || m.stream === 'bidi',
            ...(m.idempotency === undefined
              ? {}
              : { options: { idempotencyLevel: LEVELS[m.idempotency] } }),
          })),
        },
      ],
    });
    const registry = createFileRegistry(file, (name) =>
      name === 'google/protobuf/timestamp.proto'
        ? file_google_protobuf_timestamp
        : name === 'google/protobuf/empty.proto'
          ? file_google_protobuf_empty
          : undefined,
    );
    const service = registry.getService(`${model.package}.${model.service.name}`);
    if (service === undefined) {
      throw setupError('leyyo.grpc.contract.no-service', `${model.service.name} was not built`, {
        hint: 'The descriptor of a contract is built from its model; a missing service is a bug of leyyo.',
        fix: 'Report it with the contract.',
      });
    }
    this.service = service;
  }

  toPlain(message: Message): Plain {
    const model = this._messages.get(message.$typeName);
    const source = message as unknown as Plain;
    if (model === undefined) {
      return {};
    }
    const plain: Plain = {};
    for (const field of model.fields) {
      const chosen =
        field.oneof === undefined ? undefined : (source[field.oneof] as Plain | undefined);
      const value =
        field.oneof === undefined
          ? source[field.local]
          : chosen?.['case'] === field.local
            ? chosen['value']
            : undefined;
      if (value === undefined || (field.label === 'optional' && value === null)) {
        continue;
      }
      plain[field.local] =
        field.label === 'repeated'
          ? (value as unknown[]).map((i) => this._toValue(field, i))
          : field.label === 'map'
            ? Object.fromEntries(
                Object.entries(value as Plain).map(([k, i]) => [k, this._toValue(field, i)]),
              )
            : this._toValue(field, value);
    }
    return plain;
  }

  fromPlain(schema: DescMessage, plain: unknown): Message {
    return create(schema, this._init(schema.typeName, plain) as MessageInitShape<typeof schema>);
  }

  private _init(typeName: string, plain: unknown): Plain {
    const model = this._messages.get(typeName);
    if (model === undefined || !isPlain(plain)) {
      return {};
    }
    const init: Plain = {};
    for (const field of model.fields) {
      const value = plain[field.local];
      if (value === undefined || value === null) {
        continue;
      }
      if (field.oneof !== undefined) {
        // The first member of a oneof that is set is the one sent.
        init[field.oneof] ??= { case: field.local, value: this._fromValue(field, value, typeName) };
        continue;
      }
      init[field.local] =
        field.label === 'repeated'
          ? (Array.isArray(value) ? value : []).map((i: unknown) =>
              this._fromValue(field, i, typeName),
            )
          : field.label === 'map'
            ? Object.fromEntries(
                Object.entries(isPlain(value) ? value : {}).map(([k, i]) => [
                  k,
                  this._fromValue(field, i, typeName),
                ]),
              )
            : this._fromValue(field, value, typeName);
    }
    return init;
  }

  /** A value of a message as the DTO holds it. */
  private _toValue(field: ProtoFieldModel, value: unknown): unknown {
    if (field.value === 'integer') {
      return this._integerOf(value as bigint);
    }
    if (field.value === 'date') {
      const t = value as Timestamp;
      return new Date(Number(t.seconds) * 1000 + Math.floor(t.nanos / 1_000_000));
    }
    if (field.type.kind === 'enum') {
      const found = this._enums
        .get(this._fullName(field.type.name))
        ?.values.find((v) => v.number === value);
      return found?.literal;
    }
    if (field.type.kind === 'message') {
      return this.toPlain(value as Message);
    }
    return value;
  }

  /**
   * A 64-bit integer of a message as the DTO holds it: a number while it is a safe integer, else
   * its decimal string (the plain form of a bigint, as `serialize` makes it), so no digit above
   * 2^53 is lost; `_fromValue` reads both back.
   */
  private _integerOf(value: bigint): number | string {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : String(value);
  }

  /**
   * A value of the plain answer (after `serialize`) as the message holds it; `owner` is the full
   * name of the message of the field.
   * @throws {TimestampInvalidError} for a date field without a valid date.
   * @throws {IntegerInvalidError} for an integer field without a whole number.
   */
  private _fromValue(field: ProtoFieldModel, value: unknown, owner: string): unknown {
    switch (field.value) {
      case 'integer':
      case 'bigint': {
        const integer = this._bigintOf(value);
        if (integer === undefined) {
          throw new IntegerInvalidError({ field: field.local, messageType: owner });
        }
        return integer;
      }
      case 'date': {
        const ms = new Date(value as string | number).getTime();
        if (!Number.isFinite(ms)) {
          throw new TimestampInvalidError({ field: field.local, messageType: owner });
        }
        // Floored seconds keep the nanos at 0 to 999,999,999, before 1970 too, as Timestamp wants.
        const seconds = Math.floor(ms / 1000);
        return { seconds: BigInt(seconds), nanos: (ms - seconds * 1000) * 1_000_000 };
      }
      case 'plain':
        break;
    }
    if (field.type.kind === 'enum') {
      return (
        this._enums.get(this._fullName(field.type.name))?.values.find((v) => v.literal === value)
          ?.number ?? 0
      );
    }
    if (field.type.kind === 'message') {
      return this._init(this._fullName(field.type.name), value);
    }
    return value;
  }

  /**
   * An integer of the plain answer as a bigint: a bigint, a whole number or the decimal text of one
   * (`_integerOf` makes it for values above 2^53). `BigInt` throws native errors for the rest
   * (`1.5`, `NaN`, `'x'`), so they are refused before it: `undefined` for them.
   */
  private _bigintOf(value: unknown): bigint | undefined {
    if (typeof value === 'bigint') {
      return value;
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      return BigInt(value);
    }
    if (typeof value === 'string' && /^\s*[-+]?\d+\s*$/.test(value)) {
      return BigInt(value);
    }
    return undefined;
  }

  private _descriptor(message: ProtoMessageModel): DescriptorInit {
    const nested: DescriptorInit[] = [];
    const oneofs: { name: string }[] = [];
    const fields = message.fields.map((f): FieldInit => {
      const base = {
        name: f.name,
        number: f.number,
        jsonName: f.local,
        ...this._typeOf(f.type),
      };
      if (f.label === 'repeated') {
        return { ...base, label: Label.REPEATED };
      }
      if (f.label === 'map') {
        const entry = `${f.local.charAt(0).toUpperCase()}${f.local.slice(1)}Entry`;
        nested.push({
          name: entry,
          options: { mapEntry: true },
          field: [
            {
              name: 'key',
              number: 1,
              jsonName: 'key',
              label: Label.OPTIONAL,
              type: FieldType.STRING,
            },
            {
              name: 'value',
              number: 2,
              jsonName: 'value',
              label: Label.OPTIONAL,
              ...this._typeOf(f.type),
            },
          ],
        });
        return {
          ...base,
          label: Label.REPEATED,
          type: FieldType.MESSAGE,
          typeName: `.${this._model.package}.${message.name}.${entry}`,
        };
      }
      if (f.label === 'optional') {
        // proto3 `optional` is a one-field oneof of its own, after the real ones.
        oneofs.push({ name: `_${f.name}` });
        return {
          ...base,
          label: Label.OPTIONAL,
          proto3Optional: true,
          oneofIndex: oneofs.length - 1,
        };
      }
      return { ...base, label: Label.OPTIONAL };
    });
    return {
      name: message.name,
      field: fields,
      nestedType: nested,
      oneofDecl: oneofs,
      reservedRange: message.reserved.map((n) => ({ start: n, end: n + 1 })),
    };
  }

  private _typeOf(type: ProtoType): Pick<FieldInit, 'type' | 'typeName'> {
    switch (type.kind) {
      case 'scalar':
        return { type: SCALARS[type.scalar] };
      case 'enum':
        return { type: FieldType.ENUM, typeName: this._full(type.name) };
      case 'message':
        return { type: FieldType.MESSAGE, typeName: this._full(type.name) };
    }
  }

  /** The full name of a message or an enum: a name of the model is below its package. */
  private _fullName(name: string): string {
    return name.includes('.') ? name : `${this._model.package}.${name}`;
  }

  /** The full name with a leading dot, as descriptors refer to types. */
  private _full(name: string): string {
    return name === TIMESTAMP || name === EMPTY ? `.${name}` : `.${this._model.package}.${name}`;
  }
}

/** `OrderService` → `order-service`, `orderService`. */
function names(service: string): { readonly kebab: string; readonly camel: string } {
  const kebab = service.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
  return { kebab, camel: service.charAt(0).toLowerCase() + service.slice(1) };
}

class GrpcContractImpl implements GrpcContract {
  private readonly _views = new WeakMap<AnyClass, ContractView>();
  private readonly _byService = new WeakMap<DescService, ContractView>();

  findView(service: DescService): GrpcContractView | undefined {
    return this._byService.get(service);
  }

  files(cls: AnyClass, numbers?: ProtoNumbers): GrpcProtoFiles {
    const bound = grpcApiOf(cls)?.service;
    if (bound !== undefined) {
      throw setupError(
        'leyyo.grpc.contract.bound',
        `${cls.name} stands for ${bound.typeName} of another .proto; it has no .proto of its own`,
        {
          target: cls.name,
          service: bound.typeName,
          hint: "A contract bound to a generated service (@GrpcApi(name, { service })) takes its messages from that service; the .proto is the other side's.",
          fix: `Leave ${cls.name} out of the files written; write the .proto only of code-first contracts without service.`,
        },
      );
    }
    const model = protoBuilder.build(cls, numbers);
    const contract = `${cls.name} (${model.package}.${model.service.name})`;
    const { kebab, camel } = names(model.service.name);
    const numbersName = `${camel}Numbers`;
    return {
      protoPath: model.path,
      proto: protoPrinter.proto(model, contract),
      numbersPath: `${kebab}.numbers.ts`,
      numbers: protoPrinter.numbers(model.numbers, numbersName, contract),
      numbersName,
    };
  }

  viewOf(cls: AnyClass): GrpcContractView {
    let view = this._views.get(cls);
    if (view === undefined) {
      const api = grpcApiOf(cls);
      if (api !== undefined && api.numbers === undefined && api.service === undefined) {
        throw setupError(
          'leyyo.grpc.contract.no-numbers',
          `@GrpcApi('${api.name}') of ${cls.name} has no numbers; they keep the .proto stable`,
          {
            contract: api.name,
            target: cls.name,
            hint: 'The field numbers of a code-first contract are kept in a generated module next to its .proto, so a field never changes its number; a contract served without them could not match its .proto.',
            fix: `Generate the files with the test of the package (npm run test:fix writes them: grpcContract.files(${cls.name}, ...)) and pass the numbers: @GrpcApi('${api.name}', { numbers: ... }).`,
          },
        );
      }
      view =
        api?.service === undefined
          ? new ContractView(protoBuilder.build(cls))
          : new ContractView(serviceModel.of(api.service), api.service);
      this._views.set(cls, view);
      this._byService.set(view.service, view);
    }
    return view;
  }
}

/** Code-first gRPC: the `.proto` of a contract class, and its service at run time. */
export const grpcContract: GrpcContract = new GrpcContractImpl();
