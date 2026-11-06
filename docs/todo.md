# Todo

## Workspaces

- @leyyo/grpc-grpcjs - npm > @grpc/grpc-js
- @leyyo/grpc-connect - npm > @connectrpc/connect-node
- @leyyo/grpc-web - gRPC-Web for browsers on the `http-server` port (Connect's HTTP/1.1
  handlers) @later; front ends call through the gateway

## Phases

1. Unary calls (done 2026-11-06): the repository's tooling, `@leyyo/grpc` with both areas, the
   errors, the `grpc` context and the suite; the grpcjs and connect providers, each passing the
   suite with itself and against the other.
2. Streaming (done 2026-11-06): server streaming, client streaming and bidirectional
   streaming, handlers taking and returning `AsyncIterable`s; cancellation through
   `GRPC_CALL.signal`, back pressure of the libraries; `GrpcClient` streaming calls; the suite's
   streaming cases. With it the call fields of `ctx.9` (`grpcCall`) and `GRPC_CALL` in the handler
   context (`ctx.6.2`), asked by leyyo/common-mono for @leyyo/core 4.1.56.
3. Contracts (postponed 2026-11-06):
   - The `.proto` files of services: where they live and how other languages get them.
     Proposed: a `proto/` folder in each service's `{name}-types` workspace, generated into its
     `src/gen`, `buf lint` and `buf breaking` in its `npm run check`, the `.proto` files
     published with the package (`files: ["dist", "proto"]`), other languages reading them from the
     GitHub repository (buf takes a git repository as a dependency). The Buf Schema Registry
     (buf.build: versioned modules and generated SDKs per language, private modules on paid plans)
     later, when many consumers of other languages come. Not `src/assets`: the files are build
     inputs that buf checks, not files read at run time (`ast`). The decision goes into the leyyo
     rules.
   - Input validation (postponed 2026-11-06): generated messages are not DTO classes, so the
     leyyo rules do not check them. Proposed: protovalidate (`buf.validate` options in the
     `.proto`, `@bufbuild/protovalidate`), run by the server before the handler; a request that
     fails is `INVALID_ARGUMENT` with a validation error of `@leyyo/core` (by its name, the failed
     fields in its params, never the values).

## Later

- A fork per stream message (`ctx.9.5`): the messages of a stream run in the call's context; a
  message context of its own (its own id, values set per message) needs the handler to be called
  per message, or a hook of the core.

- Health checking (`grpc.health.v1`) with leyyo/app-mono's health, for the gRPC probes of
  Kubernetes; server reflection, for `grpcurl` and Postman.
- Error texts in the caller's language (`localizeErrorReply` of HTTP has no gRPC twin yet).
- `@Authenticate` and the other middleware of leyyo/caller-mono, once they take `grpc` calls.
- `leyyo generate grpc-controller` and a `buf generate` step in leyyo/cli-mono.
- The gRPC port in the Kubernetes yaml and the gateway (the devops topic).
- TLS options for calls that leave the cluster.
- `durationThreshold` of the `grpc-client` provider and of `GrpcClient`, as in `http-client`.
- `peer` of `GRPC_CALL` with Connect (its handler context does not give the client's address).
- `grpc-server` and `grpc-client` in `BUILTIN_PROVIDER_AREAS` of `@leyyo/core` (leyyo/common-mono).
