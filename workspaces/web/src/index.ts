// The guard first: a second copy fails before any of its code runs.
import './guard.ts';

// gRPC-Web on the port of the HTTP server, for browsers.
export { GrpcWebConfig, GrpcWebHost, grpcWeb, type GrpcWeb } from './grpc-web.ts';
