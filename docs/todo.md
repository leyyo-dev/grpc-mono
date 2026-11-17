# Todo

## Later

- [9][low] Add the gRPC port to the Kubernetes yaml and the gateway (the devops topic).
- [12][np] Fill `peer` of `GRPC_CALL` with Connect (its handler context does not give the
  client's address).

## From the notes (user, 2026-11-17)

- [16][low] Make the Connect test `[13.1.1]` (`duration.test.ts`) stable under load; it fails on
  timing (NestJS findings, 2026-11-14).
- [17][low] `_paramsOf` (`base/src/wire/status.ts` near 268) parses a remote `ErrorInfo` with
  `JSON.parse` unguarded; a bad one gives a native `SyntaxError` (audit 3, 1.7).

## Docs out of date (user, 2026-11-17)

Found while writing `docs/use-cases.md`; the code is right, the docs follow it.

- [18][mid] `docs/design.md` says "Plaintext only"; TLS and mutual TLS exist (`tls` in `.grpc(...)`
  and the client options, checked by `grpcTlsTool`). It also leaves out the code-first contracts
  (`@GrpcApi`, `@Rpc`, `ProtoNumbers`), health and reflection, `GrpcMethodOptions.each` and
  `grpcMetrics`.
- [19][mid] The JSDoc of `GrpcApi` (`workspaces/base/src/contract/grpc-api.ts` near 117) names
  `grpcProtoExport`, which does not exist; the API is `grpcContract.files(cls, numbers)`.
