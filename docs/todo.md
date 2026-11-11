# Todo

## Later

- [6][low] Send error texts in the caller's language (`localizeErrorReply` of HTTP has no gRPC
  twin yet).
- [7][low] Run `@Authenticate` and the other middleware of leyyo/caller-mono on gRPC, once they
  take `grpc` calls.
- [9][low] Add the gRPC port to the Kubernetes yaml and the gateway (the devops topic).
- [12][np] Fill `peer` of `GRPC_CALL` with Connect (its handler context does not give the
  client's address).
