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
