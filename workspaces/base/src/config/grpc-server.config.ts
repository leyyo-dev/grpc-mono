import { Config, Field } from '@leyyo/core';

/** The gRPC server (`GRPC_SERVER_*`); what `.grpc({ ... })` of the setup gives wins over it. */
@Config('leyyo.grpc.GrpcServerConfig', { prefix: 'GRPC_SERVER' })
export class GrpcServerConfig {
  /**
   * `GRPC_SERVER_IS_BAGGAGE_TRUSTED`: whether the server takes the context fields of a call's W3C
   * `baggage` metadata (`propagation.fromHeaders`); off by default, so a caller cannot set them.
   * An internal server whose callers are other services of the cluster turns it on, as
   * `SERVER_IS_BAGGAGE_TRUSTED` does for the HTTP server.
   */
  @Field('boolean') isBaggageTrusted = false;
}
