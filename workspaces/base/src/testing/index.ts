// The service the suite serves and calls, generated from proto/leyyo/grpc/suite/suite.proto, with
// the messages the shared tests of @leyyo/grpc-testing build.
export {
  OrderSchema,
  OrderStatus,
  SuiteService,
  WaitRequestSchema,
  type LineSchema,
  type TraceReply,
} from '../gen/leyyo/grpc/suite/suite_pb.ts';
// The google.rpc.ErrorInfo detail the shared tests read from a status.
export { ErrorInfoSchema } from '../gen/google/rpc/error_details_pb.ts';
// Throwaway certificates for the TLS tests of the providers (needs openssl).
export { grpcTestTls, type GrpcTestTls } from './tls.ts';
// A service with protovalidate rules, for the tests of request checks.
export { CheckedService } from '../gen/leyyo/grpc/suite/checked_pb.ts';
// The controller of SuiteService (SuiteGrpc), which the tests of the providers serve, and what the
// shared tests of @leyyo/grpc-testing check against it.
export { OrderLockedError, SuiteGrpc, suiteTenant, waits } from './suite-grpc.ts';
