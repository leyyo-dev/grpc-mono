import {
  create,
  toBinary,
  type DescFile,
  type DescMessage,
  type DescMethod,
  type DescService,
  type Message,
  type MessageInitShape,
} from '@bufbuild/protobuf';
import { FileDescriptorProtoSchema } from '@bufbuild/protobuf/wkt';
import {
  ServerReflection,
  ServerReflectionResponseSchema,
  type ServerReflectionRequest,
} from '../gen/grpc/reflection/v1/reflection_pb.ts';
import {
  ServerReflection as ServerReflectionAlpha,
  ServerReflectionResponseSchema as ServerReflectionResponseAlphaSchema,
} from '../gen/grpc/reflection/v1alpha/reflection_pb.ts';
import type { GrpcStream } from '../wire/stream.ts';
import type { GrpcInbound, GrpcOutcome, GrpcServiceRoute } from './provider.ts';

/** What the reflection service of a running server knows about it. */
export interface GrpcReflectionTarget {
  /** The services the server serves, the built-in ones (health, reflection) included. */
  services(): readonly DescService[];
}

/**
 * The standard gRPC server reflection, `grpc.reflection.v1.ServerReflection` and its older twin
 * `grpc.reflection.v1alpha`, so `grpcurl` and Postman list the services and read their schemas
 * without the `.proto` files. Served when the server is set up with `reflection: true`.
 */
export interface GrpcReflection {
  /** The routes of both versions of the reflection service for a server. */
  routes(target: GrpcReflectionTarget): readonly GrpcServiceRoute[];
}

/** `NOT_FOUND` and `UNIMPLEMENTED` of the gRPC status codes, as the error answers carry them. */
const NOT_FOUND = 5;
const UNIMPLEMENTED = 12;

/** The response shape both versions share; built once, made with the schema of its version. */
type ResponseInit = MessageInitShape<typeof ServerReflectionResponseSchema>;

/** One answer of the stream. */
type Answer = NonNullable<ResponseInit['messageResponse']>;

/** The files of the served services, with what they declare. */
class ReflectionIndex {
  private readonly _files = new Map<string, DescFile>();
  private readonly _bySymbol = new Map<string, DescFile>();

  constructor(services: readonly DescService[]) {
    for (const service of services) {
      this._addFile(service.file);
    }
  }

  /** The file of this name (`orders/v1/orders.proto`). */
  fileByName(name: string): DescFile | undefined {
    return this._files.get(name);
  }

  /** The file that declares a service, a method, a message or an enum by its full name. */
  fileBySymbol(symbol: string): DescFile | undefined {
    return this._bySymbol.get(symbol);
  }

  /** The file and every file it needs, each once, the file first. */
  withDependencies(file: DescFile): DescFile[] {
    const seen = new Set<DescFile>();
    const visit = (f: DescFile): void => {
      if (!seen.has(f)) {
        seen.add(f);
        f.dependencies.forEach(visit);
      }
    };
    visit(file);
    return [...seen];
  }

  private _addFile(file: DescFile): void {
    if (this._files.has(file.proto.name)) {
      return;
    }
    this._files.set(file.proto.name, file);
    for (const service of file.services) {
      this._bySymbol.set(service.typeName, file);
      for (const method of service.methods) {
        this._bySymbol.set(`${service.typeName}.${method.name}`, file);
      }
    }
    file.messages.forEach((m) => {
      this._addMessage(m, file);
    });
    for (const e of file.enums) {
      this._bySymbol.set(e.typeName, file);
    }
    file.dependencies.forEach((d) => {
      this._addFile(d);
    });
  }

  private _addMessage(message: DescMessage, file: DescFile): void {
    this._bySymbol.set(message.typeName, file);
    message.nestedMessages.forEach((m) => {
      this._addMessage(m, file);
    });
    for (const e of message.nestedEnums) {
      this._bySymbol.set(e.typeName, file);
    }
  }
}

/** The answers of one reflection stream: one per request, as the requests come. */
class ReflectionStream implements GrpcStream {
  readonly failure = undefined;
  private readonly _requests: AsyncIterable<Message> | Iterable<Message>;
  private readonly _target: GrpcReflectionTarget;
  private readonly _make: (init: ResponseInit) => Message;

  constructor(
    requests: AsyncIterable<Message> | Iterable<Message>,
    target: GrpcReflectionTarget,
    make: (init: ResponseInit) => Message,
  ) {
    this._requests = requests;
    this._target = target;
    this._make = make;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Message> {
    // The services are read once per stream: they never change after the server started.
    const services = this._target.services();
    const index = new ReflectionIndex(services);
    for await (const message of this._requests) {
      const request = message as ServerReflectionRequest;
      yield this._make({
        validHost: request.host,
        originalRequest: request,
        messageResponse: this._answer(request, services, index),
      });
    }
  }

  private _answer(
    request: ServerReflectionRequest,
    services: readonly DescService[],
    index: ReflectionIndex,
  ): Answer {
    const asked = request.messageRequest;
    switch (asked.case) {
      case 'listServices':
        return {
          case: 'listServicesResponse',
          value: { service: services.map((s) => ({ name: s.typeName })) },
        };
      case 'fileByFilename':
        return this._files(index.fileByName(asked.value), index, `file ${asked.value}`);
      case 'fileContainingSymbol':
        return this._files(index.fileBySymbol(asked.value), index, `symbol ${asked.value}`);
      case 'fileContainingExtension':
      case 'allExtensionNumbersOfType':
      case undefined:
        // Extensions are proto2; the services of Leyyo are proto3 and declare none.
        return {
          case: 'errorResponse',
          value: { errorCode: UNIMPLEMENTED, errorMessage: 'extensions are not reflected' },
        };
    }
  }

  private _files(file: DescFile | undefined, index: ReflectionIndex, what: string): Answer {
    if (file === undefined) {
      return {
        case: 'errorResponse',
        value: { errorCode: NOT_FOUND, errorMessage: `unknown ${what}` },
      };
    }
    return {
      case: 'fileDescriptorResponse',
      value: {
        fileDescriptorProto: index
          .withDependencies(file)
          .map((f) => toBinary(FileDescriptorProtoSchema, f.proto)),
      },
    };
  }
}

class GrpcReflectionImpl implements GrpcReflection {
  routes(target: GrpcReflectionTarget): readonly GrpcServiceRoute[] {
    return [
      this._route(ServerReflection, target, (init) => create(ServerReflectionResponseSchema, init)),
      // The older version has the same messages under another package.
      this._route(ServerReflectionAlpha, target, (init) =>
        create(
          ServerReflectionResponseAlphaSchema,
          init as MessageInitShape<typeof ServerReflectionResponseAlphaSchema>,
        ),
      ),
    ];
  }

  private _route(
    service: DescService,
    target: GrpcReflectionTarget,
    make: (init: ResponseInit) => Message,
  ): GrpcServiceRoute {
    const [method] = service.methods;
    return {
      service,
      methods: method === undefined ? [] : [method],
      handle: (_method: DescMethod, call: GrpcInbound): Promise<GrpcOutcome> =>
        Promise.resolve({
          ok: true,
          stream: new ReflectionStream(call.messages ?? [], target, make),
        }),
    };
  }
}

/** The gRPC server reflection of the process. */
export const grpcReflection: GrpcReflection = new GrpcReflectionImpl();
