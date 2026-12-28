// The guard first: a second copy fails before any of its code runs.
import './leyyo/guard.ts';

// gRPC-Web on the port of the HTTP server, for browsers.
export { GrpcWebConfig } from './config/grpc-web.config.ts';
export { GrpcWebHost, grpcWeb, type GrpcWeb } from './grpc-web.ts';
