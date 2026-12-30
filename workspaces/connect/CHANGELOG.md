# Changelog

## 2.0.48 (2026-12-30)

test: the hub tests run against MemoryHub of @leyyo/common-testing

## 2.0.47 (2026-12-28)

errorI18n, Timeout and Duration of the core (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.46 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.45 (2026-12-26)

grpc: @Rpc idempotency writes idempotency_level; a call ends with its handler's own signal and not with a stop (grpc-t226, grpc-t227)

## 2.0.44 (2026-12-25)

the check of unsecured handlers asks every class, whatever its name or its file; the exception for leyyo.* is gone

## 2.0.43 (2026-12-25)

raise the ranges of packages whose newer names are imported

## 2.0.42 (2026-12-25)

grpc: deadlines, streams and errors hold; outgoing calls end with the call

## 2.0.41 (2026-12-23)

a hub attached late reads the endpoints again from the package's own registry (prd.11)

## 2.0.40 (2026-12-23)

a provider attached after the host mounted joins (ws, grpc) or is refused with a named error (api-doc) (record-39)

## 2.0.39 (2026-12-17)

Same bodiless-answer fix in the gRPC client

## 2.0.38 (2026-12-16)

grpcErrorFilters and @GrpcErrorFilter (grpc-21)

## 2.0.37 (2026-12-14)

Add lazy gRPC controllers declared with their service: grpcServer.lazy (common-1665)

## 2.0.36 (2026-12-14)

Mark the Node.js-only packages: the node-only keyword and the runtime line of the README (key.1.8)

## 2.0.35 (2026-12-14)

Name the external standards the code follows with @see tags (common-155)

## 2.0.34 (2026-12-07)

Close the gRPC listener when a later start step fails; bound close while a listen is pending

- core floor ^2.0.168, server floor ^2.0.78

## 2.0.33 (2026-12-04)

grpc: mount in @OnReady, listen in @OnServe
