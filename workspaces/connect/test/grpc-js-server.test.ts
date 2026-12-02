import { GrpcClient } from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { grpcSuite } from '@leyyo/grpc-testing';
import { ConnectClientProvider } from '@leyyo/grpc-connect';
import { GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

// The server of GrpcJs, called by the client of Connect.
grpcSuite(4, {
  server: (options) => GrpcJsServerProvider.create().grpc(options).attach(),
  client: (options) => ConnectClientProvider.create().client(options).attach(),
  target: (name, target, config) =>
    GrpcClient.create(name).service(SuiteService).target(target).options(config).attach(),
});
