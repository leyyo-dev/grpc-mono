import { createServer as createHttp2Server, constants, type ServerHttp2Stream } from 'node:http2';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { create, type Message } from '@bufbuild/protobuf';
import { provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  GrpcClient,
  GrpcClientCanceledError,
  GrpcClientNetworkError,
  type GrpcCallRequest,
  type GrpcChannel,
  type GrpcFailure,
} from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';

const method = SuiteService.method.trace;

/** The port a server listens on, of the loopback interface. */
async function portOf(server: Pick<Server, 'listen' | 'address'>): Promise<number> {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

/** The failure of a unary call; `undefined` when it was answered. */
async function failureOf(
  channel: GrpcChannel,
  timeoutMs = 5_000,
): Promise<GrpcFailure | undefined> {
  const reply = await channel.unary(method, create(method.input), { metadata: {}, timeoutMs });
  return reply.ok ? undefined : reply.failure;
}

/** A server that takes the whole request, then ends the call as `end` does. */
async function brokenServer(
  end: (
    cut: (isReset?: boolean) => void,
    close: (code: number) => void,
    stream: ServerHttp2Stream,
  ) => void,
): Promise<{ target: string; count: () => number }> {
  let count = 0;
  const sockets = new Set<Socket>();
  const server = createHttp2Server();
  server.on('sessionError', () => undefined);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
  });
  server.on('stream', (stream: ServerHttp2Stream) => {
    stream.on('error', () => undefined);
    stream.resume();
    stream.on('end', () => {
      count++;
      end(
        (isReset = false) => {
          for (const socket of sockets) {
            if (isReset) {
              socket.resetAndDestroy();
            } else {
              socket.destroy();
            }
          }
        },
        (code) => {
          stream.close(code);
        },
        stream,
      );
    });
  });
  const port = await portOf(server);
  onTestFinished(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
  });
  return { target: `127.0.0.1:${String(port)}`, count: () => count };
}

describe('a call that got no answer', () => {
  test('[grpc-t205] is unsent only when no connection was made or the stream was refused, never when the connection was lost', async () => {
    provider.$testClear('grpc-client');
    const setup = ConnectClientProvider.create('unsent').client({ timeoutMs: 5_000 }).attach();
    const open = (target: string): GrpcChannel => {
      const channel = setup.open(target);
      onTestFinished(() => {
        channel.close();
      });
      return channel;
    };
    const closed = createServer();
    const port = await portOf(closed);
    await new Promise((resolve) => {
      closed.close(resolve);
    });
    const refused = await failureOf(open(`127.0.0.1:${String(port)}`));
    assert.equal(refused?.code, 14);
    assert.equal(refused.isUnsent, true);

    const refusing = await brokenServer((_cut, close) => {
      close(constants.NGHTTP2_REFUSED_STREAM);
    });
    const stream = await failureOf(open(refusing.target));
    assert.equal(stream?.code, 14);
    assert.equal(stream.isUnsent, true);

    // It took the request, then the connection ended: it may have done the call.
    const dropping = await brokenServer((cut) => {
      cut();
    });
    const lost = await failureOf(open(dropping.target));
    // The same code as a call that was never sent.
    assert.equal(lost?.code, 14);
    assert.equal(lost.isUnsent, undefined);
    assert.equal(dropping.count(), 1);
  });
});

/** The headers a gRPC answer starts with. */
const HEADERS = { ':status': 200, 'content-type': 'application/grpc' };

/** One request, for the calls that stream them. */
async function* once(message: Message): AsyncIterable<Message> {
  yield await Promise.resolve(message);
}

/** The failure of a call of each kind through `channel`, by the kind. */
const CALLS: Readonly<
  Record<
    string,
    (channel: GrpcChannel, request: GrpcCallRequest) => Promise<GrpcFailure | undefined>
  >
> = {
  unary: async (channel, request) => {
    const reply = await channel.unary(method, create(method.input), request);
    return reply.ok ? undefined : reply.failure;
  },
  'server-stream': async (channel, request) => {
    const { watch } = SuiteService.method;
    const answers = channel.serverStream(watch, create(watch.input), request);
    for await (const answer of answers) {
      assert.fail(`answered with ${answer.$typeName}`);
    }
    return answers.failure;
  },
  'client-stream': async (channel, request) => {
    const { sum } = SuiteService.method;
    const reply = await channel.clientStream(sum, once(create(sum.input)), request);
    return reply.ok ? undefined : reply.failure;
  },
  bidi: async (channel, request) => {
    const { echo } = SuiteService.method;
    const answers = channel.bidiStream(echo, once(create(echo.input)), request);
    for await (const answer of answers) {
      assert.fail(`answered with ${answer.$typeName}`);
    }
    return answers.failure;
  },
};

/** A client provider whose channels are closed with the test. */
function opener(name: string): (target: string) => GrpcChannel {
  provider.$testClear('grpc-client');
  const setup = ConnectClientProvider.create(name).client({ timeoutMs: 5_000 }).attach();
  return (target) => {
    const channel = setup.open(target);
    onTestFinished(() => {
      channel.close();
    });
    return channel;
  };
}

describe('a call whose connection was lost', () => {
  test('[grpc-t209] is unavailable and never unsent, on every kind of call and however the connection ended', async () => {
    const open = opener('lost');
    const ways: Readonly<Record<string, Parameters<typeof brokenServer>[0]>> = {
      closed: (cut) => {
        cut();
      },
      'closed in the middle of the answer': (cut, _close, stream) => {
        stream.respond(HEADERS);
        setTimeout(cut, 30, false);
      },
      reset: (cut) => {
        cut(true);
      },
      'ended by the server': (_cut, _close, { session }) => {
        session?.destroy();
      },
      'ended by the server with an error': (_cut, _close, { session }) => {
        session?.destroy(undefined, constants.NGHTTP2_INTERNAL_ERROR);
      },
      'cancelled by the server': (_cut, close) => {
        close(constants.NGHTTP2_CANCEL);
      },
    };
    for (const [way, end] of Object.entries(ways)) {
      for (const [kind, call] of Object.entries(CALLS)) {
        const server = await brokenServer(end);
        const lost = await call(open(server.target), { metadata: {}, timeoutMs: 5_000 });
        assert.equal(lost?.code, 14, `${way}, ${kind}: ${lost?.message ?? 'answered'}`);
        assert.equal(lost.isUnsent, undefined, `${way}, ${kind}`);
        assert.equal(server.count(), 1);
      }
    }
  });

  test('[grpc-t210] is canceled when the caller aborted it, and a status the server sent stays as it is, whatever its text', async () => {
    const open = opener('canceled');
    for (const [kind, call] of Object.entries(CALLS)) {
      const caller = new AbortController();
      const waiting = await brokenServer(() => {
        caller.abort();
      });
      const aborted = await call(open(waiting.target), {
        metadata: {},
        timeoutMs: 5_000,
        signal: caller.signal,
      });
      assert.equal(aborted?.code, 1, kind);

      // The status of a server that passes on what a call of its own failed with.
      for (const [code, text] of [
        [1, 'Call cancelled'],
        [1, 'http/2 stream closed with error code CANCEL (0x8)'],
        [14, 'No connection established'],
        [14, 'http/2 stream closed with error code REFUSED_STREAM (0x7)'],
      ] as const) {
        const answering = await brokenServer((_cut, _close, stream) => {
          stream.respond(HEADERS, { waitForTrailers: true });
          stream.on('wantTrailers', () => {
            stream.sendTrailers({ 'grpc-status': String(code), 'grpc-message': text });
          });
          stream.end();
        });
        const sent = await call(open(answering.target), { metadata: {}, timeoutMs: 5_000 });
        assert.equal(sent?.code, code, `${kind}: ${text}`);
        assert.equal(sent.message, text);
        assert.equal(sent.isUnsent, undefined, `${kind}: ${text}`);
      }
    }
  });

  test('[grpc-t213] is a GrpcClientNetworkError of the client, a GrpcClientCanceledError only for its own signal', async () => {
    opener('client');
    const dropping = await brokenServer((cut) => {
      cut();
    });
    const client = GrpcClient.create('dropped')
      .service(SuiteService)
      .target(dropping.target)
      .attach();
    onTestFinished(() => {
      client.close();
    });
    assert.ok(
      (await testTool.rejectionOf(client.call('trace', {}))) instanceof GrpcClientNetworkError,
    );

    const caller = new AbortController();
    const waiting = await brokenServer(() => {
      caller.abort();
    });
    const patient = GrpcClient.create('patient')
      .service(SuiteService)
      .target(waiting.target)
      .attach();
    onTestFinished(() => {
      patient.close();
    });
    const call = patient.call('trace', {}, { signal: caller.signal });
    assert.ok((await testTool.rejectionOf(call)) instanceof GrpcClientCanceledError);
  });
});

/** A server of its own, outside the pool. */
class EchoServer extends ConnectServerProvider {
  constructor() {
    super('echo-test', { grpc: { port: 0, host: '127.0.0.1', drainTimeoutMs: 100 } });
  }
}

/** A proxy whose connections go silent without closing, as when a host or a NAT entry is gone. */
async function silencingProxy(target: number): Promise<{ target: string; silence: () => void }> {
  const pairs: { client: Socket; server: Socket; isSilent: boolean }[] = [];
  const proxy = createServer((client) => {
    const pair = { client, server: connect(target, '127.0.0.1'), isSilent: false };
    pairs.push(pair);
    for (const [from, to] of [
      [pair.client, pair.server],
      [pair.server, pair.client],
    ] as const) {
      from.on('error', () => undefined);
      from.on('data', (d) => {
        if (!pair.isSilent) {
          to.write(d);
        }
      });
      from.on('close', () => {
        if (!pair.isSilent) {
          to.destroy();
        }
      });
    }
  });
  const port = await portOf(proxy);
  onTestFinished(() => {
    for (const pair of pairs) {
      pair.client.destroy();
      pair.server.destroy();
    }
    proxy.close();
  });
  return {
    target: `127.0.0.1:${String(port)}`,
    silence: () => {
      for (const pair of pairs) {
        pair.isSilent = true;
      }
    },
  };
}

describe('a connection that went silent', () => {
  test(
    '[grpc-t206] is replaced once a ping got no answer (keepAliveMs, pingIntervalMs); without pings every call fails',
    { timeout: 20_000 },
    async () => {
      const server = new EchoServer();
      server.addService({
        service: SuiteService,
        methods: SuiteService.methods,
        handle: () => Promise.resolve({ ok: true, message: create(method.output) }),
      });
      const { port } = await server.listen();
      onTestFinished(() => server.close());
      /** Whether calls through `open`'s channel work again within 3 s of the silence. */
      const recovers = async (open: (target: string) => GrpcChannel): Promise<boolean> => {
        const proxy = await silencingProxy(port);
        const channel = open(proxy.target);
        onTestFinished(() => {
          channel.close();
        });
        assert.equal(await failureOf(channel), undefined);
        proxy.silence();
        const end = performance.now() + 3_000;
        while (performance.now() < end) {
          if ((await failureOf(channel, 150)) === undefined) {
            return true;
          }
        }
        return false;
      };
      provider.$testClear('grpc-client');
      const shared = ConnectClientProvider.create('pinged')
        .client({ timeoutMs: 5_000 })
        .connect({ pingTimeoutMs: 200 })
        .attach();
      assert.equal(await recovers((t) => shared.open(t, undefined, { keepAliveMs: 300 })), true);
      assert.equal(await recovers((t) => shared.open(t)), false);
      provider.$testClear('grpc-client');
      const own = ConnectClientProvider.create('own')
        .client({ timeoutMs: 5_000 })
        .connect({ pingIntervalMs: 300, pingTimeoutMs: 200 })
        .attach();
      assert.equal(await recovers((t) => own.open(t)), true);
    },
  );
});
