import { execFileSync } from 'node:child_process';
import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { MethodOptions_IdempotencyLevel as Level } from '@bufbuild/protobuf/wkt';
import {
  ValidationError,
  defineLiteral,
  Field,
  Input,
  Output,
  provider,
  registry,
  testResets,
} from '@leyyo/core';
import {
  GrpcApi,
  GrpcClient,
  type GrpcClientProvider,
  grpcContract,
  IntegerInvalidError,
  TimestampInvalidError,
  GrpcController,
  grpcServer,
  type GrpcServerProvider,
  type ProtoNumbers,
  Rpc,
  rpcContract,
} from '@leyyo/grpc';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

// leyyo-define:literal
const ITEMS = ['draft', 'paid', 'shipped'] as const;
type OrderState = (typeof ITEMS)[number];
const OrderStateItems: readonly [OrderState, ...OrderState[]] = ITEMS;
defineLiteral([...OrderStateItems], 'test.grpc.contract.OrderState');

class LineDto {
  @Field('leyyo.core.PlainText')
  sku!: string;
  @Field('leyyo.core.Integer')
  quantity!: number;
}

class OrderIdDto {
  @Field('leyyo.core.Integer')
  orderId!: number;
}

class TotalDto {
  @Field('leyyo.core.Integer')
  count!: number;
  @Field('leyyo.core.Integer')
  quantity!: number;
}

class OrderDto {
  @Field('leyyo.core.Integer')
  id!: number;
  @Field('leyyo.core.PlainText')
  title!: string;
  @Field('number')
  total!: number;
  @Field('boolean')
  isPaid!: boolean;
  @Field('bigint')
  bigTotal!: bigint;
  @Field('date')
  createdAt!: Date;
  @Field('test.grpc.contract.OrderState')
  state!: OrderState;
  @Field('List<test.grpc.contract.LineDto>')
  lines!: LineDto[];
  @Field('Map<leyyo.core.PlainText, leyyo.core.Integer>')
  stock!: Map<string, number>;
  @Field('leyyo.core.PlainText | undefined')
  note?: string;
  @Field("'low' | 'high'")
  priority!: 'low' | 'high';
}

// The DTOs are named by FQN in the field types above.
import { setFqn } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { vitestKit } from '@leyyo/test/vitest';
setFqn(LineDto, 'test.grpc.contract.LineDto');

const numbers: ProtoNumbers = {
  messages: {
    LineDto: { numbers: { sku: 1, quantity: 2 }, reserved: [] },
    OrderDto: {
      numbers: {
        id: 1,
        title: 2,
        total: 3,
        isPaid: 4,
        bigTotal: 5,
        createdAt: 6,
        state: 7,
        lines: 8,
        stock: 9,
        note: 10,
        priority: 11,
      },
      reserved: [],
    },
    OrderIdDto: { numbers: { orderId: 1 }, reserved: [] },
    TotalDto: { numbers: { count: 1, quantity: 2 }, reserved: [] },
  },
  enums: {
    OrderDtoPriority: {
      numbers: { ORDER_DTO_PRIORITY_LOW: 1, ORDER_DTO_PRIORITY_HIGH: 2 },
      reserved: [],
    },
    OrderState: {
      numbers: { ORDER_STATE_DRAFT: 1, ORDER_STATE_PAID: 2, ORDER_STATE_SHIPPED: 3 },
      reserved: [],
    },
  },
};

@GrpcApi('shop.v1.OrderService', { numbers })
class OrderApi {
  @Rpc()
  @Input(OrderIdDto)
  @Output(OrderDto)
  getOrder(input: OrderIdDto): Promise<OrderDto> {
    return rpcContract(input);
  }

  @Rpc({ stream: 'server' })
  @Input(OrderIdDto)
  @Output(LineDto)
  watchLines(input: OrderIdDto): AsyncIterable<LineDto> {
    return rpcContract(input);
  }

  @Rpc({ stream: 'client' })
  @Input(LineDto)
  @Output(TotalDto)
  sumLines(inputs: AsyncIterable<LineDto>): Promise<TotalDto> {
    return rpcContract(inputs);
  }

  @Rpc({ stream: 'bidi' })
  @Input(LineDto)
  @Output(LineDto)
  echoLines(inputs: AsyncIterable<LineDto>): AsyncIterable<LineDto> {
    return rpcContract(inputs);
  }
}

const CREATED = new Date('2026-11-11T10:00:00.250Z');

@GrpcController(OrderApi)
class OrderGrpc extends OrderApi {
  override getOrder(input: OrderIdDto): Promise<OrderDto> {
    if (input.orderId === 0) {
      return Promise.reject(ValidationError.of([], { field: 'orderId' }));
    }
    return Promise.resolve(
      Object.assign(new OrderDto(), {
        id: input.orderId,
        title: 'desk',
        total: 12.5,
        isPaid: true,
        bigTotal: 9007199254740993n,
        createdAt: CREATED,
        state: 'paid',
        lines: [Object.assign(new LineDto(), { sku: 'a-1', quantity: 2 })],
        stock: new Map([['a-1', 7]]),
        priority: 'high',
      }),
    );
  }

  override async *watchLines(input: OrderIdDto): AsyncIterable<LineDto> {
    for (let i = 1; i <= 2; i++) {
      await Promise.resolve();
      yield Object.assign(new LineDto(), { sku: `l-${String(input.orderId)}`, quantity: i });
    }
  }

  override async sumLines(inputs: AsyncIterable<LineDto>): Promise<TotalDto> {
    const total = Object.assign(new TotalDto(), { count: 0, quantity: 0 });
    for await (const line of inputs) {
      assert.ok(line instanceof LineDto);
      total.count += 1;
      total.quantity += line.quantity;
    }
    return total;
  }

  override async *echoLines(inputs: AsyncIterable<LineDto>): AsyncIterable<LineDto> {
    for await (const line of inputs) {
      assert.ok(line instanceof LineDto);
      yield Object.assign(new LineDto(), {
        sku: line.sku.toUpperCase(),
        quantity: line.quantity * 2,
      });
    }
  }
}

/** A valid line, then one without a sku. */
async function* brokenLines(): AsyncIterable<LineDto> {
  yield* linesOf(1);
  yield Object.assign(new LineDto(), { sku: '', quantity: 1 });
}

/** The lines a client sends, as DTOs. */
async function* linesOf(...quantities: number[]): AsyncIterable<LineDto> {
  for (const [index, quantity] of quantities.entries()) {
    await Promise.resolve();
    yield Object.assign(new LineDto(), { sku: `s-${String(index)}`, quantity });
  }
}

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

/** What `buf lint` finds in `dir`, as it prints it on stdout; empty when it finds nothing. */
function bufLint(dir: string): string {
  const error = testTool.errorOf(() =>
    execFileSync('npx', ['buf', 'lint', dir], { stdio: 'pipe' }),
  );
  return error === undefined ? '' : String((error as { stdout: Buffer }).stdout);
}

describe('the .proto of a contract', () => {
  test('[grpc-t88] maps every field type, keeps the given numbers and compiles with buf', () => {
    const files = grpcContract.files(OrderApi, numbers);
    assert.equal(files.protoPath, 'shop/v1/order_service.proto');
    assert.equal(files.numbersPath, 'order-service.numbers.ts');
    assert.ok(files.proto.includes('package shop.v1;'));
    assert.ok(files.proto.includes('import "google/protobuf/timestamp.proto";'));
    assert.ok(files.proto.includes('rpc GetOrder(OrderIdDto) returns (OrderDto);'));
    assert.ok(files.proto.includes('rpc WatchLines(OrderIdDto) returns (stream LineDto);'));
    for (const line of [
      'int64 id = 1;',
      'string title = 2;',
      'double total = 3;',
      'bool is_paid = 4;',
      'int64 big_total = 5;',
      'google.protobuf.Timestamp created_at = 6;',
      'OrderState state = 7;',
      'repeated LineDto lines = 8;',
      'map<string, int64> stock = 9;',
      'optional string note = 10;',
      'OrderDtoPriority priority = 11;',
      'ORDER_STATE_UNSPECIFIED = 0;',
      'ORDER_STATE_PAID = 2;',
    ]) {
      assert.ok(files.proto.includes(line));
    }
    // buf compiles it, so other languages can generate from it.
    const dir = vitestKit.tempFolder({
      [files.protoPath]: files.proto,
      // The buf.yaml of a {name}-contracts package (leyyo rule mon.2.2.7): DTOs are reused.
      'buf.yaml':
        'version: v2\nlint:\n  use: [STANDARD]\n  except: [RPC_REQUEST_STANDARD_NAME, RPC_RESPONSE_STANDARD_NAME, RPC_REQUEST_RESPONSE_UNIQUE]\n',
    }).path;
    execFileSync('npx', ['buf', 'build', dir], { stdio: 'pipe' });
    // buf lists what it found on stdout; nothing is found.
    assert.equal(bufLint(dir), '');
  }, 60_000);

  test('[grpc-t89] a removed field gives its number up for good; a new one takes the next', () => {
    const changed: ProtoNumbers = {
      ...numbers,
      messages: {
        ...numbers.messages,
        LineDto: { numbers: { sku: 1, quantity: 2, oldField: 3 }, reserved: [4] },
      },
    };
    const files = grpcContract.files(OrderApi, changed);
    assert.ok(files.proto.includes('reserved 3, 4;'));
    assert.match(
      files.numbers,
      /"LineDto": \{\s*"numbers": \{[^}]*\},\s*"reserved": \[\s*3,\s*4\s*\]/,
    );
    assert.ok(!files.numbers.includes('oldField'));
    const fresh = grpcContract.files(OrderApi, undefined);
    assert.ok(fresh.numbers.includes('export const orderServiceNumbers: ProtoNumbers ='));
  });
});

// The doc decorators of leyyo/doc-mono, which this repository does not install: the builder reads
// them by their FQN.
registry.defineCategory('doc');
const describedDef = registry.define<string>({
  fqn: 'leyyo.doc.Description',
  targets: ['class', 'method', 'field'],
  category: 'doc',
});
const Described = describedDef.factory((text: string) => describedDef.decorate(text));

@Described('The id of a stock item.')
class StockIdDto {
  @Described('The stock keeping unit.')
  @Field('leyyo.core.PlainText')
  sku!: string;
}

@Described('A stock item and how many are left.')
class StockDto {
  @Described('The stock keeping unit.')
  @Field('leyyo.core.PlainText')
  sku!: string;

  @Described('How many are left.')
  @Field('leyyo.core.Integer')
  left!: number;
}

@Described('The stock of the shop.')
@GrpcApi('shop.v1.StockService')
class StockApi {
  @Described('How many of an item are left.')
  @Rpc()
  @Input(StockIdDto)
  @Output(StockDto)
  getStock(input: StockIdDto): Promise<StockDto> {
    return rpcContract(input);
  }
}

describe('comments of a contract', () => {
  test('[grpc-t90] the doc decorators become the comments, which buf lint asks for', () => {
    const files = grpcContract.files(StockApi);
    assert.ok(files.proto.includes('// The stock of the shop.\nservice StockService {'));
    assert.ok(files.proto.includes('  // How many of an item are left.\n  rpc GetStock('));
    assert.ok(files.proto.includes('  // How many are left.\n  int64 left = 2;'));
    const dir = vitestKit.tempFolder({
      [files.protoPath]: files.proto,
      'buf.yaml':
        'version: v2\nlint:\n  use: [STANDARD, COMMENT_SERVICE, COMMENT_RPC, COMMENT_MESSAGE, COMMENT_ENUM]\n  except: [RPC_REQUEST_STANDARD_NAME, RPC_RESPONSE_STANDARD_NAME, RPC_REQUEST_RESPONSE_UNIQUE]\n',
    }).path;
    assert.equal(bufLint(dir), '');
  }, 60_000);
});

@GrpcApi('shop.v1.ShelfService', {
  numbers: {
    messages: {
      StockIdDto: { numbers: { sku: 1 }, reserved: [] },
      StockDto: { numbers: { sku: 1, left: 2 }, reserved: [] },
    },
    enums: {},
  },
})
class ShelfApi {
  @Rpc({ idempotency: 'no-side-effects' })
  @Input(StockIdDto)
  @Output(StockDto)
  getShelf(input: StockIdDto): Promise<StockDto> {
    return rpcContract(input);
  }

  @Rpc({ idempotency: 'idempotent' })
  @Input(StockIdDto)
  @Output(StockDto)
  clearShelf(input: StockIdDto): Promise<StockDto> {
    return rpcContract(input);
  }

  @Rpc()
  @Input(StockIdDto)
  @Output(StockDto)
  takeOne(input: StockIdDto): Promise<StockDto> {
    return rpcContract(input);
  }
}

describe('a contract that says what may be done twice', () => {
  test('[grpc-t226] idempotency of @Rpc is the idempotency_level of the .proto and of the service', () => {
    const { proto, protoPath } = grpcContract.files(ShelfApi);
    assert.ok(
      proto.includes(
        'rpc GetShelf(StockIdDto) returns (StockDto) {\n    option idempotency_level = NO_SIDE_EFFECTS;\n  }',
      ),
    );
    assert.ok(proto.includes('option idempotency_level = IDEMPOTENT;'));
    assert.ok(proto.includes('rpc TakeOne(StockIdDto) returns (StockDto);'));
    const dir = vitestKit.tempFolder({ [protoPath]: proto, 'buf.yaml': 'version: v2\n' }).path;
    execFileSync('npx', ['buf', 'build', dir], { stdio: 'pipe' });
    // What the client asks before it calls a method again.
    const { method } = grpcContract.viewOf(ShelfApi).service;
    assert.deepEqual(
      ['getShelf', 'clearShelf', 'takeOne'].map((name) => method[name]?.idempotency),
      [Level.NO_SIDE_EFFECTS, Level.IDEMPOTENT, Level.IDEMPOTENCY_UNKNOWN],
    );
  }, 60_000);
});

const pairs: readonly [string, () => GrpcServerProvider, () => GrpcClientProvider][] = [
  [
    'grpc-js',
    () => GrpcJsServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach(),
    () => GrpcJsClientProvider.create().attach(),
  ],
  [
    'connect',
    () => ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach(),
    () => ConnectClientProvider.create().attach(),
  ],
];

for (const [tech, server, client] of pairs) {
  describe(`a contract served by ${tech}`, () => {
    test(`[grpc-t91] the handler takes and gives DTOs; a client of its service gets DTO data`, async () => {
      server();
      client();
      grpcServer.mount({ controllers: [OrderGrpc] });
      const address = await grpcServer.listen();
      const { service } = grpcContract.viewOf(OrderApi);
      const orders = GrpcClient.create('orders')
        .service(service)
        .target(`127.0.0.1:${String(address?.port)}`)
        .options({ timeoutMs: 5_000 })
        .attach();
      // Plain data in, DTO data out: the client of a contract's service converts both ways.
      const order = (await orders.call('getOrder', { orderId: 7 })) as unknown as Record<
        string,
        unknown
      >;
      assert.equal(order['id'], 7);
      assert.equal(order['title'], 'desk');
      assert.equal(order['bigTotal'], 9007199254740993n);
      assert.equal(order['state'], 'paid');
      assert.equal(order['priority'], 'high');
      testMatch.same(order['createdAt'], CREATED);
      testMatch.same(order['stock'], { 'a-1': 7 });
      assert.equal(order['note'], undefined);
      const lines: unknown[] = [];
      for await (const line of orders.callServerStream('watchLines', { orderId: 3 })) {
        lines.push((line as unknown as { quantity: number }).quantity);
      }
      testMatch.same(lines, [1, 2]);
    });

    test(`[grpc-t92] a client of the contract sends and gets DTO data`, async () => {
      server();
      client();
      grpcServer.mount({ controllers: [OrderGrpc] });
      const address = await grpcServer.listen();
      const orders = GrpcClient.create('orders-dto')
        .contract(OrderApi)
        .target(`127.0.0.1:${String(address?.port)}`)
        .options({ timeoutMs: 5_000 })
        .attach()
        .asContract(OrderApi);
      const order = await orders.getOrder(Object.assign(new OrderIdDto(), { orderId: 9 }));
      testMatch.like(order, {
        id: 9,
        title: 'desk',
        isPaid: true,
        bigTotal: 9007199254740993n,
        state: 'paid',
        priority: 'high',
        stock: { 'a-1': 7 },
      });
      testMatch.same(order.createdAt, CREATED);
      testMatch.same(order.lines, [{ sku: 'a-1', quantity: 2 }]);
      const quantities: number[] = [];
      for await (const line of orders.watchLines(Object.assign(new OrderIdDto(), { orderId: 4 }))) {
        quantities.push(line.quantity);
      }
      testMatch.same(quantities, [1, 2]);
    });

    test(`[grpc-t138] a client-streaming and a bidi method take each request as a DTO`, async () => {
      server();
      client();
      grpcServer.mount({ controllers: [OrderGrpc] });
      const address = await grpcServer.listen();
      const orders = GrpcClient.create('orders-streams')
        .contract(OrderApi)
        .target(`127.0.0.1:${String(address?.port)}`)
        .options({ timeoutMs: 5_000 })
        .attach()
        .asContract(OrderApi);
      testMatch.like(await orders.sumLines(linesOf(2, 3, 4)), { count: 3, quantity: 9 });
      testMatch.like(await orders.sumLines(linesOf()), { count: 0, quantity: 0 });
      const echoed: LineDto[] = [];
      for await (const line of orders.echoLines(linesOf(1, 5))) {
        echoed.push(line);
      }
      testMatch.same(echoed, [
        { sku: 'S-0', quantity: 2 },
        { sku: 'S-1', quantity: 10 },
      ]);
    });

    test(`[grpc-t139] a request of a stream that breaks its DTO fails the call with ValidationError`, async () => {
      server();
      client();
      grpcServer.mount({ controllers: [OrderGrpc] });
      const address = await grpcServer.listen();
      const orders = GrpcClient.create('orders-broken')
        .contract(OrderApi)
        .target(`127.0.0.1:${String(address?.port)}`)
        .options({ timeoutMs: 5_000 })
        .attach()
        .asContract(OrderApi);
      // An empty sku breaks LineDto (PlainText refuses an empty value).
      const sumError = await testTool.rejectionOf(orders.sumLines(brokenLines()));
      assert.ok(sumError instanceof ValidationError);
      const echoed: number[] = [];
      const echoError = await testTool.rejectionOf(
        (async () => {
          for await (const line of orders.echoLines(brokenLines())) {
            echoed.push(line.quantity);
          }
        })(),
      );
      assert.ok(echoError instanceof ValidationError);
      // The request before the broken one was answered.
      testMatch.same(echoed, [2]);
    });

    test(`[grpc-t143] a ValidationError of a unary handler reaches the client as itself, 422 and all`, async () => {
      server();
      client();
      grpcServer.mount({ controllers: [OrderGrpc] });
      const address = await grpcServer.listen();
      const orders = GrpcClient.create('orders-invalid')
        .contract(OrderApi)
        .target(`127.0.0.1:${String(address?.port)}`)
        .options({ timeoutMs: 5_000 })
        .attach()
        .asContract(OrderApi);
      // 422 and 400 share INVALID_ARGUMENT; the class comes from the name, not from the status.
      const failed = await testTool.rejectionOf(
        orders.getOrder(Object.assign(new OrderIdDto(), { orderId: 0 })),
      );
      assert.ok(failed instanceof ValidationError);
      assert.equal(failed.params['$status'], 422);
      assert.equal(failed.params['field'], 'orderId');
    });
  });
}

describe('dates of a contract', () => {
  test('[grpc-t93] a date before 1970 keeps its nanos positive; one that is no date is an input error', () => {
    const view = grpcContract.viewOf(OrderApi);
    const schema = view.service.method['getOrder']?.output;
    assert.notEqual(schema, undefined);
    if (schema === undefined) {
      return;
    }
    const at = (createdAt: unknown): { seconds: bigint; nanos: number } =>
      (
        view.fromPlain(schema, { createdAt }) as unknown as {
          createdAt: { seconds: bigint; nanos: number };
        }
      ).createdAt;
    const before = new Date('1969-12-31T23:59:59.250Z');
    testMatch.like(at(before.toISOString()), { seconds: -1n, nanos: 250_000_000 });
    testMatch.same(
      view.toPlain(view.fromPlain(schema, { createdAt: before.toISOString() }))['createdAt'],
      before,
    );
    testMatch.like(at(CREATED.toISOString()), {
      seconds: BigInt(Math.floor(CREATED.getTime() / 1000)),
      nanos: 250_000_000,
    });
    assert.throws(() => at('not a date'), TimestampInvalidError);
    const error = testTool.errorOf(() => at('not a date'));
    testMatch.like((error as TimestampInvalidError).params, {
      field: 'createdAt',
      messageType: 'shop.v1.OrderDto',
    });
  });
});

describe('integers of a contract', () => {
  test('[grpc-t142] an integer field without a whole number is an input error, never a native one', async () => {
    const view = grpcContract.viewOf(OrderApi);
    const schema = view.service.method['getOrder']?.output;
    assert.notEqual(schema, undefined);
    if (schema === undefined) {
      return;
    }
    const of = (plain: Record<string, unknown>): Record<string, unknown> =>
      view.fromPlain(schema, plain);
    assert.equal(of({ id: 7 })['id'], 7n);
    assert.equal(of({ bigTotal: '9007199254740993' })['bigTotal'], 9007199254740993n);
    for (const [field, value] of [
      ['id', 1.5],
      ['id', Number.NaN],
      ['bigTotal', 'x'],
      ['bigTotal', '1.5'],
    ] as const) {
      const error = testTool.errorOf(() => of({ [field]: value }));
      assert.ok(error instanceof IntegerInvalidError, `${field} = ${String(value)}`);
      testMatch.like(error.params, { field, messageType: 'shop.v1.OrderDto' });
    }
    ConnectClientProvider.create().attach();
    const orders = GrpcClient.create('orders-integers')
      .contract(OrderApi)
      .target('127.0.0.1:1')
      .options({ timeoutMs: 1_000 })
      .attach()
      .asContract(OrderApi);
    const sent = await testTool.rejectionOf(
      orders.getOrder(Object.assign(new OrderIdDto(), { orderId: 1.5 })),
    );
    assert.ok(sent instanceof IntegerInvalidError);
    testMatch.like(sent.params, { field: 'orderId', messageType: 'shop.v1.OrderIdDto' });
  });
});

describe('the server after a close', () => {
  test('[grpc-t94] close forgets the handlers and the routes, so a mount starts anew', async () => {
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    ConnectClientProvider.create().attach();
    grpcServer.mount({ controllers: [OrderGrpc] });
    await grpcServer.listen();
    assert.equal(grpcServer.routes.length, 1);
    await grpcServer.close();
    assert.equal(grpcServer.routes.length, 0);
    testMatch.same(grpcServer.paths, []);
    provider.$testClear('grpc-server');
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    grpcServer.mount({ controllers: [OrderGrpc] });
    const address = await grpcServer.listen();
    assert.equal(grpcServer.routes.length, 1);
    const orders = GrpcClient.create('orders-again')
      .contract(OrderApi)
      .target(`127.0.0.1:${String(address?.port)}`)
      .options({ timeoutMs: 5_000 })
      .attach()
      .asContract(OrderApi);
    assert.equal((await orders.getOrder(Object.assign(new OrderIdDto(), { orderId: 5 }))).id, 5);
  });
});
