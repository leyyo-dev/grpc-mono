// The shared tests of gRPC providers; only for their test files (needs Vitest).
export { grpcSuite, type GrpcSuiteSetup } from './grpc-suite.ts';
// The service the suite serves and calls, generated from proto/leyyo/grpc/suite/suite.proto.
export { SuiteService } from '../gen/leyyo/grpc/suite/suite_pb.ts';
