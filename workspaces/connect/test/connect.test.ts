import { GrpcClient } from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';
import { grpcSuite } from '@leyyo/grpc-testing';
import { ConnectClientProvider, ConnectServerProvider } from '@leyyo/grpc-connect';

// The server of Connect, called by the client of Connect.
grpcSuite(3, {
  server: (options) => ConnectServerProvider.create().grpc(options).attach(),
  client: (options) => ConnectClientProvider.create().client(options).attach(),
  target: (name, target, config) =>
    GrpcClient.create(name).service(SuiteService).target(target).options(config).attach(),
});
