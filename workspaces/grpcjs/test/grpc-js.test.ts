import { GrpcClient } from '@leyyo/grpc';
import { grpcSuite, SuiteService } from '@leyyo/grpc/testing';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

grpcSuite(2, {
  server: (options) => GrpcJsServerProvider.create().grpc(options).attach(),
  client: (options) => GrpcJsClientProvider.create().client(options).attach(),
  target: (name, target) => GrpcClient.create(name).service(SuiteService).target(target).attach(),
});
