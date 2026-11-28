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

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 monorepo

🟦 typescript

🟥 x-monorepo

# @leyyo/grpc-mono

gRPC of the Leyyo platform for Node.js: the `grpc-server` and `grpc-client` areas and their
providers. The design is in `docs/design.md`, the later phases in `docs/todo.md` of leyyo/common-mono.

Workspaces (each versions on its own):

- `workspaces/base`: `@leyyo/grpc`, the areas, the controllers, the clients and the errors
  (`x-be-component`).
- `workspaces/testing`: `@leyyo/grpc-testing`, the shared provider tests on Vitest, a dev
  dependency of tests only (`x-be-component`).
- `workspaces/grpcjs`: `@leyyo/grpc-grpcjs`, the providers on `@grpc/grpc-js` (`x-be-component`).
- `workspaces/connect`: `@leyyo/grpc-connect`, the providers on Connect-ES (`x-be-component`).
- `workspaces/web`: `@leyyo/grpc-web`, gRPC-Web for browsers on the port of the HTTP server (`x-be-component`).

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
