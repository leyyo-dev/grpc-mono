// The shared tests of gRPC providers; only for their test files (needs Vitest).
export { grpcSuite, type GrpcSuiteSetup } from './grpc-suite.ts';
// The service the suite serves and calls, generated from proto/leyyo/grpc/suite/suite.proto.
export { SuiteService } from '../gen/leyyo/grpc/suite/suite_pb.ts';
// Throwaway certificates for the TLS tests of the providers (needs openssl).
export { grpcTestTls, type GrpcTestTls } from './tls.ts';
// A service with protovalidate rules, for the tests of request checks.
export { CheckedService } from '../gen/leyyo/grpc/suite/checked_pb.ts';
