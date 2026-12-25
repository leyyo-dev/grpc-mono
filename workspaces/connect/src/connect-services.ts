import { create, type DescMethod, type DescService, type Message } from '@bufbuild/protobuf';
import type { GrpcFailure, GrpcInbound, GrpcServiceRoute } from '@leyyo/grpc';
import {
  Code,
  ConnectError,
  createContextKey,
  type ContextKey,
  type HandlerContext,
  type ServiceImpl,
} from '@connectrpc/connect';

/** A Connect handler of one method: a request or the requests in, an answer or the answers out. */
type MethodHandler = (
  request: Message & AsyncIterable<Message>,
  context: HandlerContext,
) => Promise<Message> | AsyncIterable<Message>;

/** The request headers as text metadata, keys in lower case; binary entries are left out. */
function textOf(headers: Headers): Record<string, string> {
  const text: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (!key.endsWith('-bin')) {
      text[key.toLowerCase()] = value;
    }
  });
  return text;
}

/**
 * Turns the routes of `@leyyo/grpc` into service implementations of Connect, for a Connect server
 * and for the gRPC-Web routes of `@leyyo/grpc-web` alike.
 */
export interface ConnectServices {
  /**
   * The key of the caller's address in the context values of a request (`contextValues` of a
   * universal request): the connection's address, never one from a header. The handler gets it as
   * `peer` of the call, so `CALL_REQUEST.ip` and `CALL_REQUEST.peer` have it.
   */
  readonly peerKey: ContextKey<string | undefined>;
  /**
   * The key of whether the transport trusts the caller's W3C `baggage` (`contextValues` of a
   * universal request); the handler gets it as `isBaggageTrusted` of the call. Left unset, the
   * gRPC server's own `isBaggageTrusted` decides, and without one `PROPAGATION_TRUSTED_KINDS` of
   * `@leyyo/core` (none by default); gRPC-Web on the HTTP server sets the HTTP server's answer.
   */
  readonly baggageTrustKey: ContextKey<boolean | undefined>;
  /**
   * The key of whether the server cut the call itself, past the drain time of its stop
   * (`contextValues` of a universal request); the handler gets it as `isServerCut` of the call.
   */
  readonly serverCutKey: ContextKey<(() => boolean) | undefined>;
  /** The implementation of a route's service: each method runs the route's handler. */
  implement(route: GrpcServiceRoute): Partial<ServiceImpl<DescService>>;
}

/** The key of the caller's address in the context values of a request. */
const PEER_KEY = createContextKey<string | undefined>(undefined, {
  description: 'leyyo.grpc.peer',
});

/** The key of whether the transport trusts the caller's baggage. */
const BAGGAGE_TRUST_KEY = createContextKey<boolean | undefined>(undefined, {
  description: 'leyyo.grpc.baggage-trust',
});

/** The key of whether the server cut the call itself. */
const SERVER_CUT_KEY = createContextKey<(() => boolean) | undefined>(undefined, {
  description: 'leyyo.grpc.server-cut',
});

class ConnectServicesImpl implements ConnectServices {
  readonly peerKey = PEER_KEY;
  readonly baggageTrustKey = BAGGAGE_TRUST_KEY;
  readonly serverCutKey = SERVER_CUT_KEY;

  implement(route: GrpcServiceRoute): Partial<ServiceImpl<DescService>> {
    const implementation: Record<string, MethodHandler> = {};
    for (const method of route.methods) {
      implementation[method.localName] = this._handlerOf(route, method);
    }
    return implementation as unknown as Partial<ServiceImpl<DescService>>;
  }

  /** The Connect handler of a method, by its kind. */
  private _handlerOf(route: GrpcServiceRoute, method: DescMethod): MethodHandler {
    const isStreamIn =
      method.methodKind === 'client_streaming' || method.methodKind === 'bidi_streaming';
    const isStreamOut =
      method.methodKind === 'server_streaming' || method.methodKind === 'bidi_streaming';
    const inputOf = (request: Message & AsyncIterable<Message>) =>
      isStreamIn ? { messages: request } : { message: request };
    if (isStreamOut) {
      return (request, context) => this._write(route, method, inputOf(request), context);
    }
    return (request, context) => this._answer(route, method, inputOf(request), context);
  }

  /** Runs the call and gives its answer. */
  private async _answer(
    route: GrpcServiceRoute,
    method: DescMethod,
    input: Pick<GrpcInbound, 'message' | 'messages'>,
    context: HandlerContext,
  ): Promise<Message> {
    const outcome = await route.handle(method, inboundOf(input, context));
    if (!outcome.ok) {
      throw errorOf(outcome.failure);
    }
    setHeaders(context, outcome.metadata);
    if ('message' in outcome) {
      return outcome.message;
    }
    let last: Message | undefined;
    for await (const message of outcome.stream) {
      last = message;
    }
    if (outcome.stream.failure !== undefined) {
      throw errorOf(outcome.stream.failure);
    }
    return last ?? create(method.output);
  }

  /**
   * Runs the call and gives its messages as they come, then the error it ended with.
   * @yields {Message} each answer, as the handler gives it.
   */
  private async *_write(
    route: GrpcServiceRoute,
    method: DescMethod,
    input: Pick<GrpcInbound, 'message' | 'messages'>,
    context: HandlerContext,
  ): AsyncIterable<Message> {
    const outcome = await route.handle(method, inboundOf(input, context));
    if (!outcome.ok) {
      throw errorOf(outcome.failure);
    }
    setHeaders(context, outcome.metadata);
    if ('message' in outcome) {
      yield outcome.message;
      return;
    }
    yield* outcome.stream;
    if (outcome.stream.failure !== undefined) {
      throw errorOf(outcome.stream.failure);
    }
  }
}

/** Sets the response headers of a call, when it has some; Connect sends them first. */
function setHeaders(
  context: HandlerContext,
  metadata: Readonly<Record<string, string>> | undefined,
): void {
  for (const [key, value] of Object.entries(metadata ?? {})) {
    context.responseHeader.set(key, value);
  }
}

/** Turns the routes of `@leyyo/grpc` into service implementations of Connect. */
export const connectServices: ConnectServices = new ConnectServicesImpl();

/** The call as the server sees it; Connect's signal aborts on cancel and on the deadline. */
function inboundOf(
  input: Pick<GrpcInbound, 'message' | 'messages'>,
  context: HandlerContext,
): GrpcInbound {
  const timeoutMs = context.timeoutMs();
  const peer = context.values.get(PEER_KEY);
  const isBaggageTrusted = context.values.get(BAGGAGE_TRUST_KEY);
  const isServerCut = context.values.get(SERVER_CUT_KEY);
  return {
    ...input,
    metadata: textOf(context.requestHeader),
    signal: context.signal,
    ...(peer === undefined ? {} : { peer }),
    ...(isBaggageTrusted === undefined ? {} : { isBaggageTrusted }),
    ...(isServerCut === undefined ? {} : { isServerCut }),
    ...(timeoutMs === undefined ? {} : { deadline: new Date(Date.now() + timeoutMs) }),
  };
}

/** The error Connect ends a call with: the status, the message and the details. */
function errorOf(failure: GrpcFailure): ConnectError {
  const name = Code[failure.code] as keyof typeof Code | undefined;
  const error = new ConnectError(failure.message, name === undefined ? Code.Internal : Code[name]);
  error.details = failure.details.map((d) => ({ type: d.type, value: d.value }));
  return error;
}
