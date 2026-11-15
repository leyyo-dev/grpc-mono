import {
  type AnyClass,
  builtin,
  defineEndpoint,
  Input,
  Output,
  registry,
  setupError,
  toNode,
  type TypeInput,
  type TypeNode,
} from '@leyyo/core';
import type { DescService } from '@bufbuild/protobuf';
import type { ProtoNumbers } from './proto-numbers.ts';

/** The contexts of a gRPC contract: served by a controller, called by a client. */
const GRPC_CONTEXTS = ['grpc', 'grpc-client'];

// The contract may be imported before the server and the client define their contexts.
for (const context of GRPC_CONTEXTS) {
  registry.defineContext(context);
}

/** Options of `@GrpcApi`. */
export interface GrpcApiOptions {
  /**
   * The field and value numbers of its messages and enums, generated next to the `.proto`
   * (`grpcContract.files`); required to serve or call it, so the numbers never change by accident.
   */
  readonly numbers?: ProtoNumbers;
  /**
   * The service generated from another `.proto` (protobuf-es) the contract stands for: its DTOs
   * become the messages of that service as they are, and no `.proto` is written from the contract
   * (`leyyo generate grpc-api --from-proto` writes such a contract).
   */
  readonly service?: DescService;
}

/** A contract as `@GrpcApi` keeps it. */
export interface GrpcApiSpec extends GrpcApiOptions {
  /** The full name of the service: `orders.v1.OrderService`. */
  readonly name: string;
}

/** How the messages of a method flow: one each way, or a stream on one side or both. */
export type RpcStream = 'none' | 'server' | 'client' | 'bidi';

/** Options of `@Rpc`. */
export interface RpcOptions {
  /** `server`: it answers a stream; `client`: it takes one; `bidi`: both. `none` by default. */
  readonly stream?: RpcStream;
  /**
   * Of a bidi method only: its handler is called once per request, each in a context of its
   * own, as `each` of `@GrpcMethod`.
   */
  readonly each?: boolean;
}

/** A method of a gRPC contract. */
export interface GrpcRpc {
  /** The member of the class, the method's name in lowerCamelCase: `getOrder`. */
  readonly member: string;
  /** The method's name in the `.proto`: `GetOrder`. */
  readonly name: string;
  readonly stream: RpcStream;
  /**
   * The input type (`@Input`), its message; `google.protobuf.Empty` without one.
   * @see Protocol Buffers (proto3)
   */
  readonly input: TypeNode | undefined;
  /** The output type (`@Output`), its message; `google.protobuf.Empty` without one. */
  readonly output: TypeNode | undefined;
}

const SERVICE_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*\.[A-Z][A-Za-z0-9]*$/;

const apiDef = builtin('leyyo.grpc.GrpcApi', () =>
  registry.define<GrpcApiSpec>({
    fqn: 'leyyo.grpc.GrpcApi',
    targets: ['class'],
    contexts: GRPC_CONTEXTS,
    tags: ['grpc'],
    validate: (spec) => {
      if (spec.service !== undefined && spec.service.typeName !== spec.name) {
        throw setupError(
          'leyyo.grpc.contract.other-service',
          `@GrpcApi('${spec.name}') is bound to ${spec.service.typeName}, another service`,
          {
            name: spec.name,
            service: spec.service.typeName,
            hint: 'A contract bound to a generated service stands for it; its name is the full name of that service.',
            fix: `Give the name of the service: @GrpcApi('${spec.service.typeName}', { service: ${spec.service.name} }).`,
          },
        );
      }
      if (!SERVICE_NAME.test(spec.name)) {
        throw setupError(
          'leyyo.grpc.contract.invalid-name',
          `@GrpcApi takes the full name of the service, its package and its name: '${spec.name}'`,
          {
            name: spec.name,
            hint: 'The name is the package of the .proto and the service in it: lower-case package parts with dots, then the service in PascalCase.',
            fix: "Give the package with its version and the service: @GrpcApi('orders.v1.OrderService', { numbers: orderServiceNumbers }).",
          },
        );
      }
    },
  }),
);

const rpcDef = builtin('leyyo.grpc.Rpc', () =>
  defineEndpoint<RpcOptions>({ fqn: 'leyyo.grpc.Rpc', context: GRPC_CONTEXTS }),
);

/**
 * A gRPC contract written in TypeScript (code first): its methods are `@Rpc` with `@Input` and
 * `@Output` DTOs, and the `.proto` is generated from it (`grpcProtoExport`). A controller serves it
 * with `@GrpcController(OrderApi)` and extends it.
 * ```ts
 * @GrpcApi('orders.v1.OrderService', { numbers: orderServiceNumbers })
 * export class OrderApi {
 *   @Rpc() @Input(OrderIdDto) @Output(OrderDto)
 *   getOrder(input: OrderIdDto): Promise<OrderDto> { return contract(input); }
 * }
 * ```
 */
export const GrpcApi = apiDef.factory((name: string, options: GrpcApiOptions = {}) =>
  apiDef.decorate({ ...options, name }),
);

/** A method of a gRPC contract; `@Rpc({ stream: 'server' })` for a streaming one. */
export const Rpc = rpcDef.factory((options: RpcOptions = {}) => rpcDef.decorate(options));

/** The contract of a class (its own `@GrpcApi` or the one it extends), when it has one. */
export function grpcApiOf(cls: AnyClass): GrpcApiSpec | undefined {
  const entry = registry.decoratorsOf(cls).find((e) => e.def.isA(apiDef));
  return entry?.options as GrpcApiSpec | undefined;
}

/** Whether a decorator entry is an `@Rpc`. */
export function isRpcEntry(entry: { readonly def: { isA(def: unknown): boolean } }): boolean {
  return entry.def.isA(rpcDef);
}

/** The methods of a gRPC contract (or of a controller extending it), in written order. */
export function rpcsOf(cls: AnyClass): readonly GrpcRpc[] {
  const entries = registry.decoratorsOf(cls);
  const typeOf = (member: string, io: typeof Input | typeof Output): TypeNode | undefined => {
    const [entry] = registry.decoratorsOf(cls, { def: registry.get(io), member });
    const type = (entry?.options as { readonly type: TypeInput } | undefined)?.type;
    return type === undefined ? undefined : toNode(type);
  };
  return entries.flatMap((e) => {
    if (e.member === undefined || !e.def.isA(rpcDef)) {
      return [];
    }
    const options = e.options as RpcOptions;
    return [
      {
        member: e.member,
        name: e.member.charAt(0).toUpperCase() + e.member.slice(1),
        stream: options.stream ?? 'none',
        input: typeOf(e.member, Input),
        output: typeOf(e.member, Output),
      },
    ];
  });
}

/**
 * The body of a method of a gRPC contract: the controller overrides it, so it never runs. It
 * takes the method's arguments, so they count as used:
 * `getOrder(input: OrderIdDto): Promise<OrderDto> { return rpcContract(input); }`
 * @throws {DeveloperError} `leyyo.grpc.not-implemented` when it runs.
 */
export function rpcContract(...input: readonly unknown[]): never {
  throw setupError(
    'leyyo.grpc.not-implemented',
    'A method of a gRPC contract was called; the controller must override it',
    {
      arguments: input.length,
      hint: 'A contract only declares its methods; the controller that extends it (@GrpcController(OrderApi)) gives their bodies.',
      fix: 'Override the method in the controller class, or call the service through a GrpcClient instead of the contract.',
    },
  );
}
