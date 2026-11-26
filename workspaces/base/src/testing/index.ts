// The service the suite serves and calls, generated from proto/leyyo/grpc/suite/suite.proto.
export { SuiteService } from '../gen/leyyo/grpc/suite/suite_pb.ts';
// Throwaway certificates for the TLS tests of the providers (needs openssl).
export { grpcTestTls, type GrpcTestTls } from './tls.ts';
// A service with protovalidate rules, for the tests of request checks.
export { CheckedService } from '../gen/leyyo/grpc/suite/checked_pb.ts';
// Defines the controller of SuiteService (SuiteGrpc), which the tests of the providers serve.
import './suite-grpc.ts';
