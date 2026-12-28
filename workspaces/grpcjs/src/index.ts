// The guard first: a second copy fails before any of its code runs.
import './leyyo/guard.ts';

// grpc-js serves the controllers and sends the calls of @leyyo/grpc.
export {
  GrpcJsServerProvider,
  GrpcJsServerSetup,
  type GrpcJsServerOptions,
  type GrpcJsServerSetupOptions,
} from './grpc-js-server.ts';
export {
  GrpcJsClientProvider,
  GrpcJsClientSetup,
  type GrpcJsClientOptions,
  type GrpcJsClientSetupOptions,
} from './grpc-js-client.ts';

// grpc-js, so applications never install their own copy.
export * as grpcJs from '@grpc/grpc-js';
