// The shared tests (they need Vitest); `@leyyo/grpc/testing` loads without it, so a script or
// an example can take its memory drivers and helpers next to those of other packages.
export { grpcSuite, type GrpcSuiteSetup } from './grpc-suite.ts';
