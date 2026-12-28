# Changelog

## 2.0.66 (2026-12-28)

errorI18n, Timeout and Duration of the core (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.65 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.64 (2026-12-26)

grpc: @Rpc idempotency writes idempotency_level; a call ends with its handler's own signal and not with a stop (grpc-t226, grpc-t227)

## 2.0.63 (2026-12-25)

the check of unsecured handlers asks every class, whatever its name or its file; the exception for leyyo.* is gone

## 2.0.62 (2026-12-25)

grpc: deadlines, streams and errors hold; outgoing calls end with the call

## 2.0.60 (2026-12-24)

eslint: the key of a developer warning is checked while writing (leyyo/developer-warning-key)

## 2.0.59 (2026-12-23)

tests: the suite passes against the built packages (test:dist); internals read from the source only

## 2.0.58 (2026-12-23)

a hub attached late reads the endpoints again from the package's own registry (prd.11)

## 2.0.57 (2026-12-23)

a provider attached after the host mounted joins (ws, grpc) or is refused with a named error (api-doc) (record-39)

## 2.0.56 (2026-12-17)

Same bodiless-answer fix in the gRPC client

## 2.0.55 (2026-12-16)

GrpcClient takes a @RemoteService: target, token, time limit, retry and circuit (grpc-20)

## 2.0.54 (2026-12-16)

gRPC calls carry their deadline in the core's callDeadline (server-441)

## 2.0.53 (2026-12-16)

grpcErrorFilters and @GrpcErrorFilter (grpc-21)

## 2.0.52 (2026-12-16)

gRPC error answers carry time and services (grpc-21)

## 2.0.51 (2026-12-16)

A remote ErrorInfo param that is not JSON keeps its text (grpc-17)

## 2.0.50 (2026-12-14)

Add lazy gRPC controllers declared with their service: grpcServer.lazy (common-1665)

## 2.0.49 (2026-12-14)

Name the external standards the code follows with @see tags (common-155)

## 2.0.48 (2026-12-11)

grpc: bounded propagated fields in tests

## 2.0.47 (2026-12-07)

Close the gRPC listener when a later start step fails; bound close while a listen is pending

- core floor ^2.0.168, server floor ^2.0.78

## 2.0.46 (2026-12-04)

grpc: mount in @OnReady, listen in @OnServe

## 2.0.45 (2026-12-04)

Skip localizing every hidden error name
