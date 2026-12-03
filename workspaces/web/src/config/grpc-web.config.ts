import { Config, Field } from '@leyyo/core';

/**
 * `GRPC_WEB_PATH`: the path below the context path that the gRPC-Web calls go to (`grpc-web`),
 * so a browser calls `/{basic-name}/grpc-web/orders.v1.OrderService/GetOrder`.
 */
@Config('leyyo.grpc.GrpcWebConfig', { prefix: 'GRPC_WEB' })
export class GrpcWebConfig {
  @Field('leyyo.core.PlainText')
  path = 'grpc-web';
}
