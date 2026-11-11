# Todo

## Workspaces

- [1][low] Add `@leyyo/grpc-web`: gRPC-Web for browsers on the `http-server` port (Connect's
  HTTP/1.1 handlers); front ends call through the gateway

## Phases

Phase 3, contracts (postponed 2026-11-06):

- [15][mid] Finish code-first contracts (`@GrpcApi`, built 2026-11-11): a client that takes and
  gives DTOs of the contract (`GrpcClient` of `grpcContract.viewOf(...).service` uses messages
  today); `buf lint` and `buf breaking` of the generated `.proto` in the check of a
  `{name}-contracts` package (leyyo rule `mon.2.2.7`).
- [3][mid] Add input validation (postponed 2026-11-06): generated messages are not DTO classes,
  so the leyyo rules do not check them. Proposed: protovalidate (`buf.validate` options in the
  `.proto`, `@bufbuild/protovalidate`), run by the server before the handler; a request that
  fails is `INVALID_ARGUMENT` with a validation error of `@leyyo/core` (by its name, the failed
  fields in its params, never the values).
- [14][low] Write the API document of the gRPC services from their `.proto` files (asked
  2026-11-10; gRPC is outside OpenAPI and AsyncAPI of leyyo/doc-mono, its contract is the
  `.proto`, kept in the service's `{name}-contracts`, leyyo rule `mon.2.2.6`).
  - Generate the pages at build time with a buf plugin (`protoc-gen-doc` proposed: HTML or
    Markdown from the comments of the `.proto` files), a step of `buf generate` next to the code.
  - Decide where they are read: published with the `{name}-contracts` package, served by the service
    next to its OpenAPI page, or sent to the central application with the other documents.
  - Check the comments in `buf lint` (its `COMMENTS` rules), so no service, method or message is
    left without a description.
  - Server reflection (`.grpc({ reflection: true })`, since 2026-11-11) covers the tools at run time (`grpcurl`, Postman); this item is the
    document people read.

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
