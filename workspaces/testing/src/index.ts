// The shared tests of the grpc packages. They need Vitest, so they live in this test-only
// package (a dev dependency); the fakes that need no Vitest stay in `@leyyo/grpc/testing`.
import './leyyo/guard.ts';

export { grpcSuite, type GrpcSuiteSetup } from './grpc-suite.ts';
