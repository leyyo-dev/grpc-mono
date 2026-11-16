import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { create, type DescMethod, type Message } from '@bufbuild/protobuf';
import {
  asl,
  ConflictError,
  NotFoundError,
  provider,
  type ProviderFactory,
  ServiceUnavailableError,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  GrpcClient,
  GrpcClientNetworkError,
  GrpcClientProvider,
  GrpcClientSetup,
  grpcClients,
  grpcStatus,
  type GrpcCallRequest,
  type GrpcChannel,
  type GrpcClientSetupOptions,
  type GrpcFailure,
  type GrpcReply,
  type GrpcStream,
} from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { GRPC_INBOUND } from '../src/wire/inbound.ts';

const CANCELLED: GrpcFailure = { code: 1, message: 'cancelled', details: [] };

/** A channel that answers with `reply` and keeps the requests it was given. */
class FakeChannel implements GrpcChannel {
  readonly requests: GrpcCallRequest[] = [];
  readonly sent: Message[] = [];
  reply: GrpcReply | undefined;

  unary(method: DescMethod, _message: Message, request: GrpcCallRequest): Promise<GrpcReply> {
    this.requests.push(request);
    return Promise.resolve(this.reply ?? { ok: true, message: create(method.output) });
  }

  serverStream(): GrpcStream {
    return {
      failure: undefined,
      async *[Symbol.asyncIterator](): AsyncIterator<Message> {
        // No answers.
      },
    };
  }

  async clientStream(
    method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): Promise<GrpcReply> {
    this.requests.push(request);
    try {
      for await (const message of messages) {
        this.sent.push(message);
      }
    } catch {
      // As grpc-js does: a broken source cancels the call.
      return { ok: false, failure: CANCELLED };
    }
    return { ok: true, message: create(method.output) };
  }

  bidiStream(
    _method: DescMethod,
    messages: AsyncIterable<Message>,
    request: GrpcCallRequest,
  ): GrpcStream {
    this.requests.push(request);
    const stream = {
      failure: undefined as GrpcFailure | undefined,
      async *[Symbol.asyncIterator](): AsyncIterator<Message> {
        try {
          for await (const message of messages) {
            yield message;
          }
        } catch {
          stream.failure = CANCELLED;
        }
      },
    };
    return stream;
  }

  close(): void {
    // Nothing to close.
  }
}

const channel = new FakeChannel();

class FakeClientProvider extends GrpcClientProvider<undefined> {
  readonly native = undefined;

  static create(): GrpcClientSetup<FakeClientProvider> {
    const factory: ProviderFactory<FakeClientProvider, GrpcClientSetupOptions> = (o, n) =>
      new FakeClientProvider(n, o);
    return new GrpcClientSetup(undefined, factory);
  }

  protected constructor(name: string | undefined, options: Readonly<GrpcClientSetupOptions>) {
    super('fake', name, options.client);
  }

  open(): GrpcChannel {
    return channel;
  }
}

function attached(): GrpcClient<typeof SuiteService> {
  FakeClientProvider.create().client({ timeoutMs: 5_000 }).attach();
  return GrpcClient.create('fake').service(SuiteService).target('orders:50052').attach();
}

afterEach(() => {
  grpcClients.$testReset();
  provider.$testClear('grpc-client');
  channel.reply = undefined;
});

/** The lines `a` and `b`, then the error. */
async function* broken(error: unknown): AsyncIterable<{ sku: string; quantity: number }> {
  await Promise.resolve();
  yield { sku: 'a', quantity: 1 };
  yield { sku: 'b', quantity: 2 };
  throw error;
}

describe('[16.1] the errors and the limits of a call', () => {
  test('[16.1.1] an answered error is kept only when it fits the status, with the duration', async () => {
    const client = attached();
    const failedWith = async (name: string, status: number): Promise<unknown> => {
      channel.reply = {
        ok: false,
        failure: grpcStatus.failureOf({ name, message: 'x', params: { id: 7 } }, status),
      };
      return testTool.rejectionOf(client.call('getOrder', { orderId: 1n }));
    };
    const fitting = await failedWith('ServiceUnavailableError', 503);
    assert.ok(fitting instanceof ServiceUnavailableError);
    testMatch.like(fitting.params, { id: 7 });
    assert.equal(typeof fitting.params['durationMs'], 'number');
    // A class unknown here: the status says what it is, never a status-less error.
    const unknown = await failedWith('RemoteOnlyError', 503);
    assert.ok(unknown instanceof ServiceUnavailableError);
    assert.ok(!(unknown instanceof GrpcClientNetworkError));
    // A known class that does not fit the status is not taken.
    const other = await failedWith('NotFoundError', 503);
    assert.ok(other instanceof ServiceUnavailableError);
    assert.ok(!(other instanceof NotFoundError));
    assert.ok((await failedWith('NotFoundError', 404)) instanceof NotFoundError);
  });

  test('[16.1.2] a call made in a handler ends with the inbound call: its deadline and its cancel', async () => {
    const client = attached();
    const inbound = new AbortController();
    await asl.run('test', async () => {
      asl.set(GRPC_INBOUND, { deadline: new Date(Date.now() + 300), signal: inbound.signal });
      await client.call('getOrder', { orderId: 1n }, { timeoutMs: 5_000 });
      await client.call('getOrder', { orderId: 1n }, { timeoutMs: 100 });
    });
    const [first, second] = channel.requests.slice(-2);
    assert.ok((first?.timeoutMs ?? NaN) <= 300);
    assert.ok((first?.timeoutMs ?? NaN) > 0);
    assert.equal(second?.timeoutMs, 100);
    assert.equal(first?.signal?.aborted, false);
    inbound.abort();
    assert.equal(first.signal.aborted, true);
    // Outside a handler the call keeps its own timeout.
    await client.call('getOrder', { orderId: 1n });
    assert.equal(channel.requests.at(-1)?.timeoutMs, 5_000);
    assert.equal(channel.requests.at(-1)?.signal, undefined);
  });

  test('[16.1.3] a client or bidi stream whose source throws fails with that error, as it is', async () => {
    const client = attached();
    const thrown = new ConflictError({ reason: 'source' });
    await assert.rejects(client.callClientStream('sum', broken(thrown)), (e: unknown) => {
      assert.equal(e, thrown);
      return true;
    });
    const seen: unknown[] = [];
    const failed = await testTool.rejectionOf(async () => {
      for await (const line of client.callBidiStream('echo', broken(thrown))) {
        seen.push(line);
      }
    });
    assert.equal(failed, thrown);
    assert.equal(seen.length, 2);
  });
});
