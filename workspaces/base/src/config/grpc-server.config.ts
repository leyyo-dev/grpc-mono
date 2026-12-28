import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The gRPC server (`GRPC_SERVER_*`); what `.grpc({ ... })` of the setup gives wins over it. */
@Config(FQN, { prefix: 'GRPC_SERVER' })
export class GrpcServerConfig {
  /**
   * `GRPC_SERVER_IS_BAGGAGE_TRUSTED`: whether the server takes the context fields of a call's W3C
   * `baggage` metadata (`propagation.fromInbound`). An internal server whose callers are other
   * services of the cluster turns it on, as `SERVER_IS_BAGGAGE_TRUSTED` does for the HTTP server.
   * The transport's own setting wins; without one `PROPAGATION_TRUSTED_KINDS` of `@leyyo/core`
   * decides (none by default).
   */
  @Field('boolean | undefined')
  isBaggageTrusted: boolean | undefined;
  /**
   * `GRPC_SERVER_SHOULD_CLOSE_UNSECURED_HANDLERS`: whether a method with neither security nor
   * `@Public` is closed in production and staging (`DEPLOY_ENV`, else `NODE_ENV`; it answers
   * `INTERNAL` with a developer error), on by default; `false` keeps it open there too, with the
   * warning only (`leyyo.grpc.method.unsecured`), as in every other environment.
   */
  @Field('boolean')
  shouldCloseUnsecuredHandlers = true;
}
