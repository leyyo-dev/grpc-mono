# Todo

## Workspaces

- [1][low] Add `@leyyo/grpc-web`: gRPC-Web for browsers on the `http-server` port (Connect's
  HTTP/1.1 handlers); front ends call through the gateway

## Later

- [4][low] Add a fork per stream message (`ctx.9.5`): the messages of a stream run in the call's
  context; a message context of its own (its own id, values set per message) needs the handler to
  be called per message, or a hook of the core.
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
