import {
  type AnyClass,
  builtin,
  type HandlerSignature,
  defineEndpoint,
  Input,
  Output,
  registry,
  setupError,
  toNode,
  typeRecords,
  type TypeInput,
  type TypeNode,
} from '@leyyo/core';
import type { DescService } from '@bufbuild/protobuf';
import type { ProtoNumbers } from './proto-numbers.ts';
import { FQN } from '../leyyo/namespace.ts';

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

/**
 * Whether a method may be done twice: `no-side-effects`, it only reads; `idempotent`, a second call
 * changes nothing more.
 */
export type RpcIdempotency = 'no-side-effects' | 'idempotent';

/** Options of `@Rpc`. */
export interface RpcOptions {
  /** `server`: it answers a stream; `client`: it takes one; `bidi`: both. `none` by default. */
  readonly stream?: RpcStream;
  /**
   * Of a bidi method only: its handler is called once per request, each in a context of its
   * own, as `each` of `@GrpcMethod`.
   */
  readonly each?: boolean;
  /**
   * Whether the method may be done twice, `option idempotency_level` of the `.proto`: a client
   * with `retry` then calls it again after a lost connection. Without it a method is called again
   * only when the server surely never processed it. A contract bound to a service of another
   * `.proto` has what that `.proto` says.
   */
  readonly idempotency?: RpcIdempotency;
}

/** A method of a gRPC contract. */
export interface GrpcRpc {
  /** The member of the class, the method's name in lowerCamelCase: `getOrder`. */
  readonly member: string;
  /** The method's name in the `.proto`: `GetOrder`. */
  readonly name: string;
  readonly stream: RpcStream;
  /** Whether it may be done twice; `undefined` when the contract does not say. */
  readonly idempotency: RpcIdempotency | undefined;
  /**
   * The input type, its message: of `@Input`, else of the first parameter of the method as
   * `leyyo extract` recorded it in `types.json` (`typeRecords.signatureOf`; the item `T` of a request
   * stream `AsyncIterable<T>`), read at the first access, so an interface can be a message.
   * `google.protobuf.Empty` for a recorded `void` and without one (a method with no parameter).
   * @see Protocol Buffers (proto3)
   */
  readonly input: TypeNode | undefined;
  /**
   * The output type, its message: of `@Output`, else the return type of the method as `leyyo extract`
   * recorded it (`Promise<T>` and a stream of `T` as `T`), read at the first access.
   * `google.protobuf.Empty` without one and for a recorded `void`.
   */
  readonly output: TypeNode | undefined;
}

const SERVICE_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*\.[A-Z][A-Za-z0-9]*$/;

const apiDef = builtin(FQN.of('GrpcApi'), () =>
  registry.define<GrpcApiSpec, 'class'>({
    fqn: FQN.of('GrpcApi'),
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

const rpcDef = builtin(FQN.of('Rpc'), () =>
  defineEndpoint<RpcOptions>({ fqn: FQN.of('Rpc'), context: GRPC_CONTEXTS }),
);

/**
 * A gRPC contract written in TypeScript (code first): its methods are `@Rpc`, their messages DTO
 * classes or interfaces, taken from the parameter and the return type as `leyyo extract` records them
 * or from `@Input` / `@Output`. The `.proto` and its numbers are generated from it
 * (`grpcContract.files(OrderApi, numbers)`). A controller serves it with
 * `@GrpcController(OrderApi)` and extends it.
 * ```ts
 * @GrpcApi('orders.v1.OrderService', { numbers: orderServiceNumbers })
 * export class OrderApi {
 *   @Rpc()
 *   getOrder(input: OrderIdDto): Promise<OrderDto> { return rpcContract(input); }
 * }
 * ```
 */
export const GrpcApi = apiDef.factory((name: string, options: GrpcApiOptions = {}) =>
  apiDef.decorate({ ...options, name }),
);

/**
 * A method of a gRPC contract; `@Rpc({ stream: 'server' })` for a streaming one,
 * `@Rpc({ idempotency: 'no-side-effects' })` for one that only reads.
 */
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

/**
 * The methods of a gRPC contract (or of a controller extending it), in written order. The types of
 * a method without `@Input` / `@Output` come from its recorded signature, the contract's for a
 * controller extending it, read at the first access of `input` / `output`.
 */
export function rpcsOf(cls: AnyClass): readonly GrpcRpc[] {
  const entries = registry.decoratorsOf(cls);
  const typeOf = (member: string, io: typeof Input | typeof Output): TypeInput | undefined => {
    const [entry] = registry.decoratorsOf(cls, { def: registry.get(io), member });
    return (entry?.options as { readonly type: TypeInput } | undefined)?.type;
  };
  return entries.flatMap((e) => {
    if (e.member === undefined || !e.def.isA(rpcDef)) {
      return [];
    }
    const member = e.member;
    const options = e.options as RpcOptions;
    const stream = options.stream ?? 'none';
    let signature: HandlerSignature | null | undefined = null;
    const recorded = (part: 'input' | 'output'): TypeNode | undefined => {
      if (signature === null) {
        signature = typeRecords.signatureOf(cls, member);
      }
      const expression = signature?.[part];
      if (expression === undefined) {
        return undefined;
      }
      // A recorded `void` is no value, as the core reads it: `undefined`, the message `Empty`.
      const node = toNode(NO_VALUE.has(expression) ? 'undefined' : expression);
      return part === 'input' && (stream === 'client' || stream === 'bidi') ? itemOf(node) : node;
    };
    const nodeOf = (part: 'input' | 'output', io: typeof Input | typeof Output) => {
      let cache: TypeNode | undefined | null = null;
      return (): TypeNode | undefined => {
        if (cache === null) {
          const type = typeOf(member, io);
          cache = type === undefined ? recorded(part) : toNode(type);
        }
        return cache;
      };
    };
    const input = nodeOf('input', Input);
    const output = nodeOf('output', Output);
    return [
      {
        member,
        name: member.charAt(0).toUpperCase() + member.slice(1),
        stream,
        idempotency: options.idempotency,
        get input() {
          return input();
        },
        get output() {
          return output();
        },
      },
    ];
  });
}

/** A recorded type that is no value: the method takes or gives none (`Empty`). */
const NO_VALUE: ReadonlySet<string> = new Set(['void', 'undefined']);

/** The wrappers of a request stream whose first type argument is one request. */
const STREAMS: ReadonlySet<string> = new Set([
  'AsyncIterable',
  'AsyncIterableIterator',
  'AsyncGenerator',
]);

/** The item `T` of a recorded request stream (`AsyncIterable<T>`); any other type as it is. */
function itemOf(node: TypeNode): TypeNode {
  const [first] = node.kind === 'ref' && STREAMS.has(node.name) ? node.args : [];
  return first ?? node;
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
