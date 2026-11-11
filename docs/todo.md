# Todo

## Later

- [6][low] Send error texts in the caller's language (`localizeErrorReply` of HTTP has no gRPC
  twin yet).
- [7][low] Run `@Authenticate` and the other middleware of leyyo/caller-mono on gRPC, once they
  take `grpc` calls.
- [8][low] Add `leyyo generate grpc-controller` and a `buf generate` step in leyyo/cli-mono.
- [9][low] Add the gRPC port to the Kubernetes yaml and the gateway (the devops topic).
- [11][low] Add `durationThreshold` to the `grpc-client` provider and to `GrpcClient`, as in
  `http-client`.
- [12][np] Fill `peer` of `GRPC_CALL` with Connect (its handler context does not give the
  client's address).
- [13][low] Add `grpc-server` and `grpc-client` to `BUILTIN_PROVIDER_AREAS` of `@leyyo/core`
  (leyyo/common-mono).
