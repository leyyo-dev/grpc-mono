import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * `GRPC_WEB_PATH`: the path below the context path that the gRPC-Web calls go to (`grpc-web`),
 * so a browser calls `/{basic-name}/grpc-web/orders.v1.OrderService/GetOrder`.
 */
@Config(FQN, { prefix: 'GRPC_WEB' })
export class GrpcWebConfig {
  @Field('leyyo.core.PlainText')
  path = 'grpc-web';
}
