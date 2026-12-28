import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  Fqn,
  Output,
  packageAssets,
  provider,
  testResets,
  typeRecords,
  ValidationError,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { vitestKit } from '@leyyo/test/vitest';
import {
  GrpcApi,
  GrpcClient,
  grpcContract,
  GrpcController,
  grpcServer,
  type ProtoNumbers,
  Rpc,
  rpcContract,
  rpcsOf,
} from '@leyyo/grpc';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';

/** The id of a parcel: an interface, known only by its record. */
interface ParcelId {
  parcelId: number;
}

/** A parcel of the depot: an interface, known only by its record. */
interface Parcel {
  id: number;
  label: string;
}

const numbers: ProtoNumbers = {
  messages: {
    Parcel: { numbers: { id: 1, label: 2 }, reserved: [] },
    ParcelId: { numbers: { parcelId: 1 }, reserved: [] },
  },
  enums: {},
};

@GrpcApi('depot.v1.ParcelService', { numbers })
@Fqn('ifacetest.ParcelApi')
class ParcelApi {
  @Rpc()
  getParcel(input: ParcelId): Promise<Parcel> {
    return rpcContract(input);
  }

  @Rpc({ stream: 'server' })
  watchParcels(input: ParcelId): AsyncIterable<Parcel> {
    return rpcContract(input);
  }

  @Rpc()
  ping(): Promise<void> {
    return rpcContract();
  }

  @Rpc()
  @Output('ifacetest.ParcelId')
  echo(input: Parcel): Promise<ParcelId> {
    return rpcContract(input);
  }
}

@GrpcController(ParcelApi)
class ParcelGrpc extends ParcelApi {
  override getParcel(input: ParcelId): Promise<Parcel> {
    return Promise.resolve({ id: input.parcelId, label: `p-${String(input.parcelId)}` });
  }

  override async *watchParcels(input: ParcelId): AsyncIterable<Parcel> {
    for (let i = 1; i <= 2; i++) {
      await Promise.resolve();
      yield { id: input.parcelId + i, label: 'w' };
    }
  }

  override ping(): Promise<void> {
    return Promise.resolve();
  }

  override echo(input: Parcel): Promise<ParcelId> {
    return Promise.resolve({ parcelId: input.id });
  }
}

/** Client and bidi streams of interfaces: each request typed by the recorded item. */
@GrpcApi('depot.v1.TallyService', { numbers })
@Fqn('ifacetest.TallyApi')
class TallyApi {
  @Rpc({ stream: 'client' })
  count(parcels: AsyncIterable<Parcel>): Promise<ParcelId> {
    return rpcContract(parcels);
  }

  @Rpc({ stream: 'bidi' })
  relabel(parcels: AsyncIterable<Parcel>): AsyncIterable<Parcel> {
    return rpcContract(parcels);
  }
}

@GrpcController(TallyApi)
class TallyGrpc extends TallyApi {
  override async count(parcels: AsyncIterable<Parcel>): Promise<ParcelId> {
    let total = 0;
    for await (const parcel of parcels) {
      total += parcel.id;
    }
    return { parcelId: total };
  }

  override async *relabel(parcels: AsyncIterable<Parcel>): AsyncIterable<Parcel> {
    for await (const parcel of parcels) {
      yield { id: parcel.id, label: parcel.label.toUpperCase() };
    }
  }
}

/** The parcels a client sends, as plain data; a label of `''` breaks `PlainText`. */
async function* parcelsOf(...labels: string[]): AsyncIterable<Parcel> {
  for (const [index, label] of labels.entries()) {
    await Promise.resolve();
    yield { id: index + 1, label };
  }
}

/** A contract whose method takes an input that neither `@Input` nor a record types. */
@GrpcApi('depot.v1.LostService')
@Fqn('ifacetest.LostApi')
class LostApi {
  @Rpc()
  find(input: ParcelId): Promise<Parcel> {
    return rpcContract(input);
  }
}

/** Writes the types.json `leyyo extract` would write for `ParcelApi`, as the application's. */
function recordTypes(): void {
  const integer = { type: 'leyyo.core.Integer' };
  const dir = vitestKit.tempFolder({
    'leyyo/types.json': JSON.stringify({
      version: 1,
      package: { name: 'app' },
      types: {
        'ifacetest.ParcelId': { fields: { parcelId: integer } },
        'ifacetest.Parcel': {
          fields: { id: integer, label: { type: 'leyyo.core.PlainText' } },
        },
      },
      handlers: {
        'ifacetest.ParcelApi.getParcel': {
          input: 'ifacetest.ParcelId',
          output: 'ifacetest.Parcel',
        },
        'ifacetest.ParcelApi.watchParcels': {
          input: 'ifacetest.ParcelId',
          output: 'ifacetest.Parcel',
        },
        'ifacetest.ParcelApi.ping': { output: 'void' },
        'ifacetest.ParcelApi.echo': { input: 'ifacetest.Parcel', output: 'ifacetest.Parcel' },
        // A stream parameter recorded as its item, as `leyyo extract` records it.
        'ifacetest.TallyApi.count': { input: 'ifacetest.Parcel', output: 'ifacetest.ParcelId' },
        'ifacetest.TallyApi.relabel': { input: 'ifacetest.Parcel', output: 'ifacetest.Parcel' },
      },
    }),
  }).path;
  packageAssets.useAppDir(dir);
  typeRecords.$testReset();
}

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  packageAssets.$testReset();
  typeRecords.$testReset();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

describe('messages of interfaces', () => {
  test('[grpc-t149] an @Rpc without @Input / @Output takes its messages from the recorded signature, read at the first access', () => {
    // Read before the file exists: rpcsOf itself reads no types.json.
    const rpcs = rpcsOf(ParcelApi);
    const inherited = rpcsOf(ParcelGrpc);
    recordTypes();
    const [get, watch, ping, echo] = rpcs;
    const [inheritedGet] = inherited;
    assert.ok(get !== undefined && watch !== undefined && ping !== undefined);
    assert.ok(echo !== undefined && inheritedGet !== undefined);
    testMatch.like(get.input, { kind: 'ref', name: 'ifacetest.ParcelId' });
    testMatch.like(get.output, { kind: 'ref', name: 'ifacetest.Parcel' });
    // The item of a stream, as `leyyo extract` records it.
    testMatch.like(watch.output, { kind: 'ref', name: 'ifacetest.Parcel' });
    // No parameter is no input; a recorded void is no value.
    assert.equal(ping.input, undefined);
    testMatch.like(ping.output, { kind: 'ref', name: 'undefined' });
    // @Output wins over the record; the input still comes from it.
    testMatch.like(echo.output, { kind: 'ref', name: 'ifacetest.ParcelId' });
    testMatch.like(echo.input, { kind: 'ref', name: 'ifacetest.Parcel' });
    // A controller extending the contract finds the contract's record.
    testMatch.like(inheritedGet.input, { kind: 'ref', name: 'ifacetest.ParcelId' });
    const files = grpcContract.files(ParcelApi, numbers);
    assert.ok(files.proto.includes('rpc GetParcel(ParcelId) returns (Parcel);'));
    assert.ok(files.proto.includes('rpc WatchParcels(ParcelId) returns (stream Parcel);'));
    assert.ok(
      files.proto.includes('rpc Ping(google.protobuf.Empty) returns (google.protobuf.Empty);'),
    );
    assert.ok(files.proto.includes('int64 parcel_id = 1;'));
    assert.ok(files.proto.includes('string label = 2;'));
  });

  test('[grpc-t150] a method with a parameter of no known type is refused, never written as Empty', () => {
    recordTypes();
    assert.throws(
      () => grpcContract.files(LostApi),
      testMatch.error({
        name: 'DeveloperError',
        message: testMatch.text('takes an input of no known type'),
        params: { method: 'LostApi.find' },
      }),
    );
  });

  test('[grpc-t151] a contract of interfaces is served and called with plain data', async () => {
    recordTypes();
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    ConnectClientProvider.create().attach();
    grpcServer.mount({ controllers: [ParcelGrpc] });
    const address = await grpcServer.listen();
    const parcels = GrpcClient.create('parcels')
      .contract(ParcelApi)
      .target(`127.0.0.1:${String(address?.port)}`)
      .options({ timeoutMs: 5_000 })
      .attach()
      .asContract(ParcelApi);
    testMatch.like(await parcels.getParcel({ parcelId: 7 }), { id: 7, label: 'p-7' });
    const ids: number[] = [];
    for await (const parcel of parcels.watchParcels({ parcelId: 10 })) {
      ids.push(parcel.id);
    }
    testMatch.same(ids, [11, 12]);
    testMatch.like(await parcels.echo({ id: 3, label: 'x' }), { parcelId: 3 });
  });

  /** Serves `TallyGrpc` and gives its client. */
  async function tally(name: string): Promise<TallyApi> {
    recordTypes();
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    ConnectClientProvider.create().attach();
    grpcServer.mount({ controllers: [TallyGrpc] });
    const address = await grpcServer.listen();
    return GrpcClient.create(name)
      .contract(TallyApi)
      .target(`127.0.0.1:${String(address?.port)}`)
      .options({ timeoutMs: 5_000 })
      .attach()
      .asContract(TallyApi);
  }

  test('[grpc-t156] a client-streaming and a bidi method take each request as the recorded interface', async () => {
    const tallies = await tally('tallies');
    testMatch.like(await tallies.count(parcelsOf('a', 'b', 'c')), { parcelId: 6 });
    testMatch.like(await tallies.count(parcelsOf()), { parcelId: 0 });
    const relabeled: Parcel[] = [];
    for await (const parcel of tallies.relabel(parcelsOf('a', 'b'))) {
      relabeled.push(parcel);
    }
    testMatch.same(relabeled, [
      { id: 1, label: 'A' },
      { id: 2, label: 'B' },
    ]);
  });

  test('[grpc-t157] a request of a stream that breaks the recorded interface fails the call with ValidationError', async () => {
    const tallies = await tally('tallies-broken');
    const countError = await testTool.rejectionOf(tallies.count(parcelsOf('a', '')));
    assert.ok(countError instanceof ValidationError);
    const relabeled: string[] = [];
    const relabelError = await testTool.rejectionOf(
      (async () => {
        for await (const parcel of tallies.relabel(parcelsOf('a', '', 'c'))) {
          relabeled.push(parcel.label);
        }
      })(),
    );
    assert.ok(relabelError instanceof ValidationError);
    // The request before the broken one was answered.
    testMatch.same(relabeled, ['A']);
  });
});
