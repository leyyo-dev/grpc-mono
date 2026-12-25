import { Fqn } from '@leyyo/core';
import { GrpcController, GrpcMethod } from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';

/** A class of the application under a name of Leyyo. */
@GrpcController(SuiteService)
@Fqn('leyyo.shop.NamedGrpc')
export class NamedGrpc {
  @GrpcMethod('trace')
  trace(): object {
    return { method: 'named' };
  }
}
