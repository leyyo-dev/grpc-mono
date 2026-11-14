import { afterEach, describe, expect, it } from 'vitest';
import { BadRequestError, Field, Fqn, Input, Output, provider, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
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
  @Field('integer') orderId!: number;
}

@Fqn('test.grpc.bound.LineDto')
class LineDto {
  @Field('text') sku!: string;
  @Field('integer') quantity!: number;
}

class OrderDto {
  @Field('integer') id!: number;
  @Field('text') user!: string;
  @Field("'open' | 'closed'") status!: 'open' | 'closed';
  @Field('List<test.grpc.bound.LineDto>') lines!: LineDto[];
  @Field('Map<text, text>') labels!: Record<string, string>;
  @Field('unknown') signature!: unknown;
  @Field('text | undefined') card?: string;
  @Field('test.grpc.bound.LineDto | undefined') voucher?: LineDto;
  @Field('number') total!: number;
  @Field('List<integer>') related!: number[];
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
  @Field('text') sku!: string;
  @Field('integer') quantity!: number;
  @Field('text') email!: string;
}

class PlaceResponseDto {
  @Field('text') sku!: string;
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
  it('[14.1.1] calls a proto-first server with DTO data: enums, lists, maps, oneofs, int64', async () => {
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
    expect(order).toMatchObject({
      id: 7,
      status: 'open',
      lines: [{ sku: 'a', quantity: 2 }],
      labels: { channel: 'web' },
      voucher: { sku: 'v', quantity: 1 },
      total: 12.5,
      related: [1, 2 ** 40],
    });
    expect(order.card).toBeUndefined();
    expect(order.signature).toEqual(new Uint8Array([1, 2, 255]));
    // The service is the generated one, as it is: the wire is the other side's.
    expect(grpcContract.viewOf(SuiteApi).service).toBe(SuiteService);
  });

  it('[14.1.2] has no .proto of its own; its name must be the service', () => {
    expect(() => grpcContract.files(SuiteApi)).toThrow(
      expect.objectContaining({ code: 'leyyo.grpc.contract.bound' }),
    );
    expect(() => {
      @GrpcApi('leyyo.grpc.suite.OtherService', { service: SuiteService })
      class WrongApi {}
      return WrongApi;
    }).toThrow(expect.objectContaining({ code: 'leyyo.grpc.contract.other-service' }));
  });

  it('[14.1.3] a controller serves the service of another .proto with DTOs; its rules still hold', async () => {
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
    expect(placed.sku).toBe('abcx3');
    const broken = await testTool.rejectionOf(
      checked.place(
        Object.assign(new PlaceRequestDto(), { sku: 'x', quantity: 3, email: 'a@b.co' }),
      ),
    );
    expect(broken).toBeInstanceOf(BadRequestError);
  });
});
