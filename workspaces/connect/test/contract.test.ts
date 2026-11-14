import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defineLiteral, Field, Input, Output, provider, registry, testResets } from '@leyyo/core';
import {
  GrpcApi,
  GrpcClient,
  type GrpcClientProvider,
  grpcContract,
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

// samet-define:literal
const ITEMS = ['draft', 'paid', 'shipped'] as const;
type OrderState = (typeof ITEMS)[number];
const OrderStateItems: readonly [OrderState, ...OrderState[]] = ITEMS;
defineLiteral([...OrderStateItems], 'test.grpc.contract.OrderState');

class LineDto {
  @Field('text') sku!: string;
  @Field('integer') quantity!: number;
}

class OrderIdDto {
  @Field('integer') orderId!: number;
}

class OrderDto {
  @Field('integer') id!: number;
  @Field('text') title!: string;
  @Field('number') total!: number;
  @Field('boolean') isPaid!: boolean;
  @Field('bigint') bigTotal!: bigint;
  @Field('date') createdAt!: Date;
  @Field('test.grpc.contract.OrderState') state!: OrderState;
  @Field('List<test.grpc.contract.LineDto>') lines!: LineDto[];
  @Field('Map<text, integer>') stock!: Map<string, number>;
  @Field('text | undefined') note?: string;
  @Field("'low' | 'high'") priority!: 'low' | 'high';
}

// The DTOs are named by FQN in the field types above.
import { setFqn } from '@leyyo/core';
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
}

const CREATED = new Date('2026-11-11T10:00:00.250Z');

@GrpcController(OrderApi)
class OrderGrpc extends OrderApi {
  override getOrder(input: OrderIdDto): Promise<OrderDto> {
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
}

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

describe('[10.1] the .proto of a contract', () => {
  it('[10.1.1] maps every field type, keeps the given numbers and compiles with buf', () => {
    const files = grpcContract.files(OrderApi, numbers);
    expect(files.protoPath).toBe('shop/v1/order_service.proto');
    expect(files.numbersPath).toBe('order-service.numbers.ts');
    expect(files.proto).toContain('package shop.v1;');
    expect(files.proto).toContain('import "google/protobuf/timestamp.proto";');
    expect(files.proto).toContain('rpc GetOrder(OrderIdDto) returns (OrderDto);');
    expect(files.proto).toContain('rpc WatchLines(OrderIdDto) returns (stream LineDto);');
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
      expect(files.proto).toContain(line);
    }
    // buf compiles it, so other languages can generate from it.
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-proto-'));
    try {
      const file = join(dir, files.protoPath);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, files.proto);
      // The buf.yaml of a {name}-contracts package (leyyo rule mon.2.2.7): DTOs are reused.
      writeFileSync(
        join(dir, 'buf.yaml'),
        'version: v2\nlint:\n  use: [STANDARD]\n  except: [RPC_REQUEST_STANDARD_NAME, RPC_RESPONSE_STANDARD_NAME, RPC_REQUEST_RESPONSE_UNIQUE]\n',
      );
      execFileSync('npx', ['buf', 'build', dir], { stdio: 'pipe' });
      // buf lists what it found on stdout; nothing is found.
      let found = '';
      try {
        execFileSync('npx', ['buf', 'lint', dir], { stdio: 'pipe' });
      } catch (e) {
        found = String((e as { stdout: Buffer }).stdout);
      }
      expect(found).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('[10.1.2] a removed field gives its number up for good; a new one takes the next', () => {
    const changed: ProtoNumbers = {
      ...numbers,
      messages: {
        ...numbers.messages,
        LineDto: { numbers: { sku: 1, quantity: 2, oldField: 3 }, reserved: [4] },
      },
    };
    const files = grpcContract.files(OrderApi, changed);
    expect(files.proto).toContain('reserved 3, 4;');
    expect(files.numbers).toMatch(
      /"LineDto": \{\s*"numbers": \{[^}]*\},\s*"reserved": \[\s*3,\s*4\s*\]/,
    );
    expect(files.numbers).not.toContain('oldField');
    const fresh = grpcContract.files(OrderApi, undefined);
    expect(fresh.numbers).toContain('export const orderServiceNumbers: ProtoNumbers =');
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
  @Field('text')
  sku!: string;
}

@Described('A stock item and how many are left.')
class StockDto {
  @Described('The stock keeping unit.')
  @Field('text')
  sku!: string;

  @Described('How many are left.')
  @Field('integer')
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

describe('[10.4] comments of a contract', () => {
  it('[10.4.1] the doc decorators become the comments, which buf lint asks for', () => {
    const files = grpcContract.files(StockApi);
    expect(files.proto).toContain('// The stock of the shop.\nservice StockService {');
    expect(files.proto).toContain('  // How many of an item are left.\n  rpc GetStock(');
    expect(files.proto).toContain('  // How many are left.\n  int64 left = 2;');
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-proto-'));
    try {
      const file = join(dir, files.protoPath);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, files.proto);
      writeFileSync(
        join(dir, 'buf.yaml'),
        'version: v2\nlint:\n  use: [STANDARD, COMMENT_SERVICE, COMMENT_RPC, COMMENT_MESSAGE, COMMENT_ENUM]\n  except: [RPC_REQUEST_STANDARD_NAME, RPC_RESPONSE_STANDARD_NAME, RPC_REQUEST_RESPONSE_UNIQUE]\n',
      );
      let found = '';
      try {
        execFileSync('npx', ['buf', 'lint', dir], { stdio: 'pipe' });
      } catch (e) {
        found = String((e as { stdout: Buffer }).stdout);
      }
      expect(found).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

for (const [index, [tech, server, client]] of pairs.entries()) {
  const suite = index + 2;

  describe(`[10.${String(suite)}] a contract served by ${tech}`, () => {
    it(`[10.${String(suite)}.1] the handler takes and gives DTOs; a client of its service gets DTO data`, async () => {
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
      expect(order['id']).toBe(7);
      expect(order['title']).toBe('desk');
      expect(order['bigTotal']).toBe(9007199254740993n);
      expect(order['state']).toBe('paid');
      expect(order['priority']).toBe('high');
      expect(order['createdAt']).toEqual(CREATED);
      expect(order['stock']).toEqual({ 'a-1': 7 });
      expect(order['note']).toBeUndefined();
      const lines: unknown[] = [];
      for await (const line of orders.callServerStream('watchLines', { orderId: 3 })) {
        lines.push((line as unknown as { quantity: number }).quantity);
      }
      expect(lines).toEqual([1, 2]);
    });

    it(`[10.${String(suite)}.2] a client of the contract sends and gets DTO data`, async () => {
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
      expect(order).toMatchObject({
        id: 9,
        title: 'desk',
        isPaid: true,
        bigTotal: 9007199254740993n,
        state: 'paid',
        priority: 'high',
        stock: { 'a-1': 7 },
      });
      expect(order.createdAt).toEqual(CREATED);
      expect(order.lines).toEqual([{ sku: 'a-1', quantity: 2 }]);
      const quantities: number[] = [];
      for await (const line of orders.watchLines(Object.assign(new OrderIdDto(), { orderId: 4 }))) {
        quantities.push(line.quantity);
      }
      expect(quantities).toEqual([1, 2]);
    });
  });
}

describe('[10.5] dates of a contract', () => {
  it('[10.5.1] a date before 1970 keeps its nanos positive; one that is no date is an input error', () => {
    const view = grpcContract.viewOf(OrderApi);
    const schema = view.service.method['getOrder']?.output;
    expect(schema).toBeDefined();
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
    expect(at(before.toISOString())).toEqual(
      expect.objectContaining({ seconds: -1n, nanos: 250_000_000 }),
    );
    expect(
      view.toPlain(view.fromPlain(schema, { createdAt: before.toISOString() }))['createdAt'],
    ).toEqual(before);
    expect(at(CREATED.toISOString())).toEqual(
      expect.objectContaining({
        seconds: BigInt(Math.floor(CREATED.getTime() / 1000)),
        nanos: 250_000_000,
      }),
    );
    expect(() => at('not a date')).toThrow(TimestampInvalidError);
    const error = (() => {
      try {
        at('not a date');
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect((error as TimestampInvalidError).params).toMatchObject({
      field: 'createdAt',
      message: 'shop.v1.OrderDto',
    });
  });
});

describe('[10.6] the server after a close', () => {
  it('[10.6.1] close forgets the handlers and the routes, so a mount starts anew', async () => {
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    ConnectClientProvider.create().attach();
    grpcServer.mount({ controllers: [OrderGrpc] });
    await grpcServer.listen();
    expect(grpcServer.routes).toHaveLength(1);
    await grpcServer.close();
    expect(grpcServer.routes).toHaveLength(0);
    expect(grpcServer.paths).toEqual([]);
    provider.$testClear('grpc-server');
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    grpcServer.mount({ controllers: [OrderGrpc] });
    const address = await grpcServer.listen();
    expect(grpcServer.routes).toHaveLength(1);
    const orders = GrpcClient.create('orders-again')
      .contract(OrderApi)
      .target(`127.0.0.1:${String(address?.port)}`)
      .options({ timeoutMs: 5_000 })
      .attach()
      .asContract(OrderApi);
    expect((await orders.getOrder(Object.assign(new OrderIdDto(), { orderId: 5 }))).id).toBe(5);
  });
});
