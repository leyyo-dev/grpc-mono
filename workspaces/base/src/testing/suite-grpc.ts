// The controller of the suite's service: defined when `@leyyo/grpc/testing` loads, so a test that
// serves SuiteService has it without the Vitest suite.
import {
  asl,
  callDeadline,
  callHandler,
  CALL_REQUEST,
  callLanguage,
  ConflictError,
  defineAslRules,
  defineEnricher,
  ErrorDef,
  ForbiddenError,
  languagePolicy,
  type HandlerContext,
  ServiceUnavailableError,
  UnauthorizedError,
} from '@leyyo/core';

import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  OrderStatus,
  SuiteService,
  type GetOrderRequest,
  type Line,
  type LineSchema,
  type OrderSchema,
  type TraceReplySchema,
  type WatchRequest,
  type WaitReplySchema,
  type WaitRequest,
} from '../gen/leyyo/grpc/suite/suite_pb.ts';

import { grpcCall } from '../server/grpc-call.ctx.ts';

import { GRPC_CALL, GrpcController, GrpcMethod } from '../server/server.ts';

import { grpcTimer } from '../wire/grpc-timer.ts';
import { FQN } from '../leyyo/namespace.ts';

/** A propagated context field, as a service declares one. */
export const suiteTenant = defineAslRules<{ tenantId: string }>(FQN.of('suite.Tenant'), {
  tenantId: { type: 'leyyo.core.PlainText', propagate: true, maxLength: 64 },
});

/** The error of a locked order, thrown by `getOrder` for order 13. */
@ErrorDef({ message: 'Order {{orderId}} is locked' })
export class OrderLockedError extends ConflictError {}

/**
 * Sets the language of a call from its metadata, as a language middleware does: the tag the
 * language policy of leyyo/core negotiates.
 */
const languageDef = defineEnricher({
  fqn: FQN.of('suite.Language'),
  contexts: ['grpc'],
  callback: (ctx: HandlerContext) => {
    const header = ctx.find(CALL_REQUEST)?.headers['accept-language'];
    const tag = header === undefined ? undefined : languagePolicy.negotiate(header);
    if (tag !== undefined) {
      callLanguage.set(tag);
    }
  },
});
const SuiteLanguage = languageDef.factory(() => languageDef.decorate());

/** Whether each `wait` call, or endless `watch`, saw its signal aborted, in the order they ended. */
export const waits: boolean[] = [];

/** The controller of the suite's service; every provider test serves it. */
@GrpcController(SuiteService)
export class SuiteGrpc {
  /**
   * An order with every kind of field; order 13 is locked, order 401 refuses the caller's token
   * and order 403 the caller.
   */
  @GrpcMethod('getOrder')
  @SuiteLanguage()
  getOrder(input: GetOrderRequest, ctx: HandlerContext): MessageInitShape<typeof OrderSchema> {
    if (input.orderId === 13n) {
      throw new OrderLockedError({ orderId: 13, user: 'ada', lines: ['a', 'b'] });
    }
    if (input.orderId === 401n) {
      throw new UnauthorizedError({ orderId: 401 });
    }
    if (input.orderId === 403n) {
      throw new ForbiddenError({ orderId: 403 });
    }
    return {
      id: input.orderId,
      user: ctx.get(GRPC_CALL).metadata['user'] ?? '',
      status: OrderStatus.OPEN,
      lines: [{ sku: 'a', quantity: 2 }],
      labels: { channel: 'web' },
      signature: new Uint8Array([1, 2, 255]),
      payment: { case: 'voucher', value: { sku: 'v', quantity: 1 } },
      total: 12.5,
      related: [1n, 2n ** 40n],
    };
  }

  /** What the call saw of the context that came with it. */
  @GrpcMethod('trace')
  trace(_input: unknown, ctx: HandlerContext): MessageInitShape<typeof TraceReplySchema> {
    const call = ctx.get(GRPC_CALL);
    return {
      correlationId: asl.correlationId ?? '',
      method: call.path,
      // The propagated field the caller sent, read back from this call's context.
      metadata: {
        ...call.metadata,
        'suite-tenant': suiteTenant.tenantId ?? '',
        // What middleware reads as the caller's request: the metadata and the address.
        'suite-request-user': ctx.get(CALL_REQUEST).headers['user'] ?? '',
        'suite-request-ip': ctx.get(CALL_REQUEST).ip ?? '',
        'suite-request-peer': ctx.get(CALL_REQUEST).peer ?? '',
        // What names the call (`callHandler.source` of @leyyo/core).
        'suite-source': callHandler.source ?? '',
        // The time the caller still waits, in the core's call deadline (server-441).
        'suite-deadline-ms': String(callDeadline.remainingMs ?? ''),
      },
      hasDeadline: call.deadline !== undefined,
      callService: grpcCall.service ?? '',
      callMethod: grpcCall.method ?? '',
      callType: grpcCall.type ?? '',
    };
  }

  /** Waits, and says whether its signal was aborted. */
  @GrpcMethod('wait')
  async wait(
    input: WaitRequest,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof WaitReplySchema>> {
    const { signal } = ctx.get(GRPC_CALL);
    await grpcTimer.sleep(input.ms, signal);
    waits.push(signal.aborted);
    return { wasAborted: signal.aborted };
  }

  /**
   * Streams until the client leaves.
   * @yields {unknown} the frames of the stream.
   */
  @GrpcMethod('watch')
  async *watch(
    input: WatchRequest,
    ctx: HandlerContext,
  ): AsyncIterable<MessageInitShape<typeof OrderSchema>> {
    const { signal } = ctx.get(GRPC_CALL);
    try {
      for (let index = 0; input.count === 0 || index < input.count; index++) {
        if (input.orderId === 13n && index === 2) {
          throw new OrderLockedError({ orderId: 13, user: 'ada', lines: [] });
        }
        yield { id: input.orderId, user: `${grpcCall.type ?? ''}:${String(index)}` };
        if (input.count === 0) {
          await grpcTimer.sleep(20, signal);
        }
      }
    } finally {
      if (input.count === 0) {
        waits.push(signal.aborted);
      }
      if (input.orderId === 66n) {
        // A handler whose clean-up fails when the client leaves.
        // eslint-disable-next-line no-unsafe-finally -- the test needs a finally that throws
        throw new ServiceUnavailableError();
      }
    }
  }

  /** Sums the lines of a client stream. */
  @GrpcMethod('sum')
  async sum(
    lines: AsyncIterable<Line>,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof LineSchema>> {
    // Fails before it reads a request, while the client still sends them.
    if (ctx.get(GRPC_CALL).metadata['suite-lock'] !== undefined) {
      throw new OrderLockedError({ orderId: 34, user: 'ada', lines: [] });
    }
    const skus: string[] = [];
    let quantity = 0;
    for await (const line of lines) {
      skus.push(line.sku);
      quantity += line.quantity;
    }
    return { sku: skus.join(','), quantity };
  }

  /**
   * Answers each line of the client stream.
   * @yields {MessageInitShape<typeof LineSchema>} each line, its sku in upper case.
   */
  @GrpcMethod('echo')
  async *echo(lines: AsyncIterable<Line>): AsyncIterable<MessageInitShape<typeof LineSchema>> {
    for await (const line of lines) {
      yield { sku: `${line.sku.toUpperCase()}:${grpcCall.type ?? ''}`, quantity: line.quantity };
    }
  }
}
