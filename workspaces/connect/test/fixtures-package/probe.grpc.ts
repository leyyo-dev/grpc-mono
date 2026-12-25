import { Fqn } from '@leyyo/core';
import { GrpcController, GrpcMethod } from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';

// Stands in for a package of Leyyo with a controller of its own (see its package.json).
@GrpcController(SuiteService)
@Fqn('leyyo.probe.ProbeGrpc')
export class ProbeGrpc {
  @GrpcMethod('sum')
  async sum(lines: AsyncIterable<unknown>): Promise<object> {
    let count = 0;
    for await (const line of lines) {
      count += line === undefined ? 0 : 1;
    }
    return { sku: 'ok', quantity: count };
  }
}
