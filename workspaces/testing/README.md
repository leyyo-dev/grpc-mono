<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
 ░████████░██░████░████████  ░███████
░██    ░██░███    ░██    ░██░██    ░██
░██    ░██░██     ░██    ░██░██
░██   ░███░██     ░███   ░██░██    ░██
 ░█████░██░██     ░██░█████  ░███████
       ░██        ░██
 ░███████         ░██

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 grpc
🟩 testing
🟩 stable
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

Runtime: Node.js only (test tooling).

# @leyyo/grpc-testing

The shared tests of the gRPC providers, on Vitest: every provider package runs them from its own
test file on a real port, the server provider serving the suite's controller and the client
provider calling it, so all of them keep the same behaviour.

```bash
npm install --save-dev vitest @leyyo/grpc-testing
```

```ts
import { grpcSuite } from '@leyyo/grpc-testing';

grpcSuite(1, { server: (o) => GrpcJsServerProvider.create().grpc(o).attach() /* , ... */ });
```

It is a test package: a dev dependency of tests only, never a dependency of production code, so
an application installed with `npm ci --omit=dev` carries neither it nor Vitest. The fakes that
need no Vitest (memory drivers and helpers) stay in `@leyyo/grpc/testing`.

## Exports

- `grpcSuite`: runs the shared tests on a real port; the two providers may be of two libraries, to prove the wire between them.

Types:

- `GrpcSuiteSetup`: what the test file attaches: `server` and `client`, the two providers, and `target`, a client of the suite's service.
