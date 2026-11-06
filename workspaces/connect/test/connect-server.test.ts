import { GrpcClient } from '@leyyo/grpc';
import { grpcSuite, SuiteService } from '@leyyo/grpc/testing';
import { GrpcJsClientProvider } from '@leyyo/grpc-grpcjs';
import { ConnectServerProvider } from '@leyyo/grpc-connect';

// The server of Connect, called by the client of GrpcJs.
grpcSuite(5, {
  server: (options) => ConnectServerProvider.create().grpc(options).attach(),
  client: (options) => GrpcJsClientProvider.create().client(options).attach(),
  target: (name, target) => GrpcClient.create(name).service(SuiteService).target(target).attach(),
});
