import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { create, type DescMethod, type Message } from '@bufbuild/protobuf';
import {
  asl,
  callDeadline,
  BadRequestError,
  ConflictError,
  DeveloperError,
  Field,
  ForbiddenError,
  Input,
  NotFoundError,
  Output,
  provider,
  type ProviderFactory,
  ServiceUnavailableError,
  UnauthorizedError,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  GrpcApi,
  GrpcClient,
  GrpcClientNetworkError,
  GrpcClientUpstreamError,
  GrpcClientProvider,
  GrpcClientSetup,
  grpcClients,
  grpcStatus,
  type GrpcCallRequest,
  type GrpcChannel,
  type GrpcClientConfig,
  type GrpcClientSetupOptions,
  type GrpcFailure,
  type GrpcReply,
  type GrpcStream,
  Rpc,
  rpcContract,
} from '@leyyo/grpc';
import { SuiteService, suiteTenant } from '@leyyo/grpc/testing';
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

/**
 * The provider, then a client of the suite's service; `internal` unless the config says otherwise,
 * as the tests of its errors call a service of the same system.
 */
function attached(
  config: GrpcClientConfig = { audience: 'internal' },
  name = 'fake',
): GrpcClient<typeof SuiteService> {
  if (provider.find(GrpcClientProvider) === undefined) {
    FakeClientProvider.create().client({ timeoutMs: 5_000 }).attach();
  }
  return (
    GrpcClient.create(name)
      .service(SuiteService)
      .target('orders:50052')
      // A target off loopback needs TLS (common-1660); the fake channel takes it as it is.
      .options({ tls: true, ...config })
      .attach()
  );
}

/** The metadata of the last call the channel was given. */
function lastMetadata(): Readonly<Record<string, string>> {
  return channel.requests.at(-1)?.metadata ?? {};
}

/** The id of a ping. */
class PingDto {
  @Field('leyyo.core.Integer')
  id!: number;
}

/** A code-first contract: a service of the same system. */
@GrpcApi('test.grpc.audience.PingService', {
  numbers: { messages: { PingDto: { numbers: { id: 1 }, reserved: [] } }, enums: {} },
})
class PingApi {
  @Rpc()
  @Input(PingDto)
  @Output(PingDto)
  ping(input: PingDto): Promise<PingDto> {
    return rpcContract(input);
  }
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

describe('the errors and the limits of a call', () => {
  test('[grpc-t67] an answered error is kept only when it fits the status, with the duration', async () => {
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

  test('[grpc-t68] a call made in a handler ends with the inbound call: its deadline and its cancel', async () => {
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

  test('[grpc-t190] a call made in a call with a deadline (an HTTP Request-Timeout) never passes it', async () => {
    const client = attached();
    await asl.run('http', async () => {
      callDeadline.set(250);
      await client.call('getOrder', { orderId: 1n }, { timeoutMs: 5_000 });
    });
    const timeoutMs = channel.requests.at(-1)?.timeoutMs ?? NaN;
    assert.ok(timeoutMs > 0 && timeoutMs <= 250, String(timeoutMs));
  });

  test('[grpc-t69] a client or bidi stream whose source throws fails with that error, as it is', async () => {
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

describe('the audience of a client', () => {
  test('[grpc-t160] an external client sends no context; the flags still override the audience', async () => {
    const sent = async (
      config: GrpcClientConfig,
      name: string,
    ): Promise<Record<string, string>> => {
      const client = attached(config, name);
      await asl.run(
        'test',
        () => {
          suiteTenant.set('tenantId', 't-8');
          return client.call('getOrder', { orderId: 1n }, { metadata: { user: 'ada' } });
        },
        { correlationId: 'corr-1' },
      );
      return { ...lastMetadata() };
    };
    const internal = await sent({ audience: 'internal' }, 'internal');
    assert.equal(internal['correlation-id'], 'corr-1');
    assert.equal(internal['baggage'], 'leyyo.grpc.suite.Tenant.tenantId=%22t-8%22');
    assert.equal(internal['user'], 'ada');
    // External: only the metadata given in code.
    testMatch.same(await sent({ audience: 'external' }, 'external'), { user: 'ada' });
    testMatch.same(await sent({}, 'by-default'), { user: 'ada' });
    // The flags win over the audience, as on HTTP; shouldPropagate follows the correlation flag.
    const opted = await sent({ audience: 'external', shouldSendCorrelationId: true }, 'opted');
    assert.equal(opted['correlation-id'], 'corr-1');
    assert.equal(opted['baggage'], 'leyyo.grpc.suite.Tenant.tenantId=%22t-8%22');
    const quiet = await sent({ audience: 'internal', shouldPropagate: false }, 'quiet');
    assert.equal(quiet['correlation-id'], 'corr-1');
    assert.equal(quiet['baggage'], undefined);
  });

  test('[grpc-t161] the audience is internal for a code-first contract, external otherwise; an unknown one is refused', () => {
    const plain = attached({}, 'plain');
    assert.equal(plain.audience, 'external');
    assert.equal(plain.shouldPassAuthErrors, false);
    const contract = GrpcClient.create('ping')
      .contract(PingApi)
      .target('ping:50052')
      .options({ tls: true })
      .attach();
    assert.equal(contract.audience, 'internal');
    assert.equal(contract.shouldPassAuthErrors, true);
    const told = attached({ audience: 'internal', shouldPassAuthErrors: false }, 'told');
    assert.equal(told.audience, 'internal');
    assert.equal(told.shouldPassAuthErrors, false);
    const refused = testTool.errorOf(() =>
      GrpcClient.create('odd')
        .service(SuiteService)
        .options({ audience: 'partner' as never }),
    );
    assert.ok(refused instanceof DeveloperError);
    assert.equal(refused.message.includes('audience'), true);
    testMatch.like(refused.params, { option: 'audience', value: 'partner' });
  });

  test('[grpc-t162] an external client revives nothing; a refusal of the remote is a 502 unless passed on', async () => {
    const failedWith = async (
      client: GrpcClient,
      name: string,
      status: number,
    ): Promise<unknown> => {
      channel.reply = {
        ok: false,
        failure: grpcStatus.failureOf(
          { name, message: `${name} said so`, params: { id: 7 } },
          status,
        ),
      };
      return testTool.rejectionOf(client.call('getOrder', { orderId: 1n }));
    };
    const external = attached({ audience: 'external' }, 'external');
    // The class of the status, never the remote's class, params or message.
    const named = await failedWith(external, 'NotFoundError', 404);
    assert.ok(named instanceof NotFoundError);
    assert.equal(named.params['id'], undefined);
    assert.equal(named.message.includes('said so'), false);
    assert.equal(typeof named.params['durationMs'], 'number');
    const busy = await failedWith(external, 'ServiceUnavailableError', 503);
    assert.ok(busy instanceof ServiceUnavailableError);
    assert.ok(!(busy instanceof GrpcClientNetworkError));
    for (const [name, status] of [
      ['UnauthorizedError', 401],
      ['ForbiddenError', 403],
    ] as const) {
      const refused = await failedWith(external, name, status);
      assert.ok(refused instanceof GrpcClientUpstreamError, name);
      assert.equal(refused.params['status'], status);
      assert.equal(refused.params['path'], '/leyyo.grpc.suite.SuiteService/GetOrder');
    }
    // An internal client passes them on, unless told otherwise.
    const internal = attached({ audience: 'internal' }, 'internal');
    assert.ok((await failedWith(internal, 'UnauthorizedError', 401)) instanceof UnauthorizedError);
    assert.ok((await failedWith(internal, 'ForbiddenError', 403)) instanceof ForbiddenError);
    const strict = attached({ audience: 'internal', shouldPassAuthErrors: false }, 'strict');
    assert.ok(
      (await failedWith(strict, 'UnauthorizedError', 401)) instanceof GrpcClientUpstreamError,
    );
    const lenient = attached({ audience: 'external', shouldPassAuthErrors: true }, 'lenient');
    const passed = await failedWith(lenient, 'UnauthorizedError', 401);
    assert.ok(passed instanceof UnauthorizedError);
    // Passed on by the class of its status: an external client still revives nothing.
    assert.equal(passed.params['id'], undefined);
  });
});

describe('the metadata of a call', () => {
  test('[grpc-t163] a metadata value gRPC cannot carry is a bad request, nothing sent and the value never in the error', async () => {
    const client = attached();
    const before = channel.requests.length;
    for (const value of ['a\r\nset-cookie: x', 'tab\there', 'café', '\u0000', 'emoji 🙂']) {
      const failed = await testTool.rejectionOf(
        client.call('getOrder', { orderId: 1n }, { metadata: { 'tenant-id': value } }),
      );
      assert.ok(failed instanceof BadRequestError, JSON.stringify(value));
      testMatch.like(failed.params, {
        key: 'tenant-id',
        path: '/leyyo.grpc.suite.SuiteService/GetOrder',
        target: 'orders:50052',
      });
      assert.equal(JSON.stringify(failed.params).includes(value), false);
      assert.equal(failed.message.includes(value), false);
    }
    // The client's own metadata is checked on every call, as sent.
    const configured = attached(
      { audience: 'internal', metadata: { 'api-key': 'x\ny' } },
      'configured',
    );
    assert.ok(
      (await testTool.rejectionOf(configured.call('getOrder', { orderId: 1n }))) instanceof
        BadRequestError,
    );
    assert.equal(channel.requests.length, before);
    // Printable ASCII and spaces go out as they are.
    await client.call('getOrder', { orderId: 1n }, { metadata: { 'tenant-id': ' a-Z ~!' } });
    assert.equal(lastMetadata()['tenant-id'], ' a-Z ~!');
  });
});
