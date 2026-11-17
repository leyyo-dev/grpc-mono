import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { BadRequestError, Field, Fqn, Input, Output, provider, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  GrpcApi,
  GrpcClient,
  GrpcController,
  grpcContract,
  grpcServer,
  Rpc,
  rpcContract,
} from '@leyyo/grpc';
// The suite's controller of SuiteService (proto first) joins every server this file starts.
import { CheckedService, SuiteService } from '@leyyo/grpc/testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';

// The DTOs `leyyo generate grpc-api --from-proto` writes for the suite's .proto.
class GetOrderRequestDto {
  @Field('leyyo.core.Integer') orderId!: number;
}

@Fqn('test.grpc.bound.LineDto')
class LineDto {
  @Field('leyyo.core.PlainText') sku!: string;
  @Field('leyyo.core.Integer') quantity!: number;
}

class OrderDto {
  @Field('leyyo.core.Integer') id!: number;
  @Field('leyyo.core.PlainText') user!: string;
  @Field("'open' | 'closed'") status!: 'open' | 'closed';
  @Field('List<test.grpc.bound.LineDto>') lines!: LineDto[];
  @Field('Map<leyyo.core.PlainText, leyyo.core.PlainText>') labels!: Record<string, string>;
  @Field('unknown') signature!: unknown;
  @Field('leyyo.core.PlainText | undefined') card?: string;
  @Field('test.grpc.bound.LineDto | undefined') voucher?: LineDto;
  @Field('number') total!: number;
  @Field('List<leyyo.core.Integer>') related!: number[];
}

@GrpcApi('leyyo.grpc.suite.SuiteService', { service: SuiteService })
class SuiteApi {
  @Rpc()
  @Input(GetOrderRequestDto)
  @Output(OrderDto)
  getOrder(input: GetOrderRequestDto): Promise<OrderDto> {
    return rpcContract(input);
  }
}

class PlaceRequestDto {
  @Field('leyyo.core.PlainText') sku!: string;
  @Field('leyyo.core.Integer') quantity!: number;
  @Field('leyyo.core.PlainText') email!: string;
}

class PlaceResponseDto {
  @Field('leyyo.core.PlainText') sku!: string;
}

@GrpcApi('leyyo.grpc.suite.CheckedService', { service: CheckedService })
class CheckedApi {
  @Rpc()
  @Input(PlaceRequestDto)
  @Output(PlaceResponseDto)
  place(input: PlaceRequestDto): Promise<PlaceResponseDto> {
    return rpcContract(input);
  }
}

@GrpcController(CheckedApi)
class CheckedGrpc extends CheckedApi {
  override place(input: PlaceRequestDto): Promise<PlaceResponseDto> {
    return Promise.resolve(
      Object.assign(new PlaceResponseDto(), { sku: `${input.sku}x${String(input.quantity)}` }),
    );
  }
}

afterEach(async () => {
  await grpcServer.close();
  await testResets.$testRun();
  provider.$testClear('grpc-server');
  provider.$testClear('grpc-client');
});

describe('[14.1] a contract bound to the service of another .proto', () => {
  test('[14.1.1] calls a proto-first server with DTO data: enums, lists, maps, oneofs, int64', async () => {
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    ConnectClientProvider.create().client({ timeoutMs: 5_000 }).attach();
    grpcServer.mount();
    const address = await grpcServer.listen();
    const suite = GrpcClient.create('suite-dto')
      .contract(SuiteApi)
      .target(`127.0.0.1:${String(address?.port)}`)
      .attach()
      .asContract(SuiteApi);
    const order = await suite.getOrder(Object.assign(new GetOrderRequestDto(), { orderId: 7 }));
    testMatch.like(order, {
      id: 7,
      status: 'open',
      lines: [{ sku: 'a', quantity: 2 }],
      labels: { channel: 'web' },
      voucher: { sku: 'v', quantity: 1 },
      total: 12.5,
      related: [1, 2 ** 40],
    });
    assert.equal(order.card, undefined);
    testMatch.same(order.signature, new Uint8Array([1, 2, 255]));
    // The service is the generated one, as it is: the wire is the other side's.
    assert.equal(grpcContract.viewOf(SuiteApi).service, SuiteService);
  });

  test('[14.1.2] has no .proto of its own; its name must be the service', () => {
    assert.throws(
      () => grpcContract.files(SuiteApi),
      testMatch.error({ code: 'leyyo.grpc.contract.bound' }),
    );
    assert.throws(
      () => {
        @GrpcApi('leyyo.grpc.suite.OtherService', { service: SuiteService })
        class WrongApi {}
        return WrongApi;
      },
      testMatch.error({ code: 'leyyo.grpc.contract.other-service' }),
    );
  });

  test('[14.1.3] a controller serves the service of another .proto with DTOs; its rules still hold', async () => {
    ConnectServerProvider.create().grpc({ port: 0, host: '127.0.0.1' }).attach();
    ConnectClientProvider.create().client({ timeoutMs: 5_000 }).attach();
    grpcServer.mount({ controllers: [CheckedGrpc] });
    const address = await grpcServer.listen();
    const checked = GrpcClient.create('checked')
      .contract(CheckedApi)
      .target(`127.0.0.1:${String(address?.port)}`)
      .attach()
      .asContract(CheckedApi);
    const placed = await checked.place(
      Object.assign(new PlaceRequestDto(), { sku: 'abc', quantity: 3, email: 'a@b.co' }),
    );
    assert.equal(placed.sku, 'abcx3');
    const broken = await testTool.rejectionOf(
      checked.place(
        Object.assign(new PlaceRequestDto(), { sku: 'x', quantity: 3, email: 'a@b.co' }),
      ),
    );
    assert.ok(broken instanceof BadRequestError);
  });
});
