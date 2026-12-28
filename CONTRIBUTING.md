# Contributing

Leyyo monorepo of gRPC (the leyyo `prv` and `mon` rules). The base package of the `grpc-server`
and `grpc-client` areas, `@leyyo/grpc` (the contract, the server, the controllers, the clients and
the shared provider tests), lives in `workspaces/base`; every provider lives in
`workspaces/{role}` and is published as `@leyyo/grpc-{role}`, holding its library's provider of
each area. The root `workspaces` field lists them in build order. The design and its decisions are
in `docs/design.md`, the later phases in `docs/todo.md` of leyyo/common-mono. The developer tools (bump, commit,
publish, banner, generate) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`); nothing
a CI runs needs it.

| Folder               | Package               | Role                                                   |
| -------------------- | --------------------- | ------------------------------------------------------ |
| `workspaces/base`    | `@leyyo/grpc`         | both areas, controllers, clients, the suite's fakes    |
| `workspaces/testing` | `@leyyo/grpc-testing` | `grpcSuite`, on Vitest (a dev dependency)              |
| `workspaces/grpcjs`  | `@leyyo/grpc-grpcjs`  | `GrpcJsServerProvider`, `GrpcJsClientProvider`         |
| `workspaces/connect` | `@leyyo/grpc-connect` | `ConnectServerProvider`, `ConnectClientProvider`       |
| `workspaces/web`     | `@leyyo/grpc-web`     | `grpcWeb`, `GrpcWebHost` (gRPC-Web on `@leyyo/server`) |

## Dependencies

- `@leyyo/core` comes from the registry; it is a peer dependency of every package, and a dev
  dependency for its own tests; `@leyyo/grpc` is linked from `workspaces/base` (`"*"`).
- The server listens on a port of its own (HTTP/2); it does not use the `http-server` area.
- `@bufbuild/protobuf` is a peer dependency of every package. The `.proto` files of the base
  package are in `workspaces/base/proto`; `npm run x:proto` there generates `src/gen` (buf and
  protoc-gen-es, root dev dependencies). Generated code is not linted, formatted or checked by
  knip; never edit it.
- The library of a provider is installed by that provider only and re-exported from it.
- Inside this repository packages resolve to their source through the `@leyyo/grpc-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.
  Every Leyyo monorepo has its own condition, so packages of another one resolve to their `dist/`.

## Code

English, JSDoc on every export, `.ts` extensions in relative imports, `import type`, full
strictness, no `any`, standard TC39 decorators, `@leyyo/core` imported first. FQNs come from each
package's `src/leyyo/namespace.ts` (`FQN.of('X')`, prefix `leyyo.grpc`), made with `leyyo g fqn leyyo.grpc -w base`.

A lazy controller (`grpcServer.lazy(entry, { service, methods })`, common-1665) is declared
through `lazyHost` of `@leyyo/core` (`handler/lazy-host.ts`), as `wsServer.lazy` of
leyyo/websocket-mono is: its methods are routed at start from the declaration, and its class is
compiled on the first call by the same `_compileController` as an eager one. Its schema comes from
`service`, never from a `@Lazy()` record, which cannot carry it (`docs/design.md`, "Decided").

A server attached after the host's ready hook (record-39): `onAttach` of the `grpc-server` area
tells `grpcServerAttachWatch` (`src/server/attach-watch.ts`), and `GrpcServerHost._startLate`
mounts it in the attach and, after `serve`, listens (`docs/design.md`, "Lifecycle", 2026-12-23).
Providers need no code for it.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[grpc-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert`
  (`import { strict as assert } from 'node:assert'`), and `testMatch` of `@leyyo/core/testing`
  where it has no form (`same`, `like`, `error`, `anyOf`, `text`, `someOf`). Never Vitest's
  `expect`; ESLint asks for `test` and for an assertion in every test.
- Every provider runs the shared provider tests (`grpcSuite` of `@leyyo/grpc-testing`, a dev
  dependency next to Vitest) on a real port, also against the other provider. The service, the
  controller and the messages they use (`SuiteService`, `SuiteGrpc`, ...) are in
  `@leyyo/grpc/testing`, which needs no Vitest.
- Test runs are quiet: test workers write nothing to stdout (`vitest.setup.ts`).
- `npm run test:dist` runs the tests on the built packages (after `npm run build`);
  `LEYYO_TEST_MODE` is `dist` then, `source` otherwise (`vitest.shared.ts`). What a package exports
  is imported by its name, never from `../src/...`. A test of an internal module is a test of the
  sources only: it is skipped under `dist` (`test.skipIf(IS_DIST)` / `describe.skipIf(IS_DIST)`)
  and loads the module with `await import(...)` in a `beforeAll` or in the test, never with a
  static import, which would register the package's classes a second time beside the built copy
  (`FQN "…" is already used`); see grpc-t68 of `workspaces/base/test/client.test.ts` (2026-12-23).
- Shared helpers come from the registry: `testTool` of `@leyyo/core/testing` (config sources, the
  errors a call throws or rejects with, a recording hook transport) and `vitestKit.tempFolder` of
  `@leyyo/test/vitest` for the `buf` checks.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of each
package it changes and leaves the others as they are. Stage the files (`git add`), then
`leyyo commit "<message>"` raises the build number of the changed packages when needed
(`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook
(`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves the
version of a package that did not change.
