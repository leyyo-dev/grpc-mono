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

_Infrastructure components for communicating with gRPC services._

🟩 leyyo
🟩 monorepo

🟦 typescript

🟥 x-monorepo

# @leyyo/grpc-mono

gRPC of the Leyyo platform for Node.js: the `grpc-server` and `grpc-client` areas and their
providers. The design is in `docs/design.md`, the later phases in `docs/todo.md` of leyyo/common-mono.

Workspaces (each versions on its own):

| Workspace                                                                      | Package                                                                    | What it is                                                                              |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [base](https://github.com/leyyo-dev/grpc-mono/tree/main/workspaces/base)       | [`@leyyo/grpc`](https://www.npmjs.com/package/@leyyo/grpc)                 | the areas, the controllers, the clients and the errors (`x-be-component`).              |
| [testing](https://github.com/leyyo-dev/grpc-mono/tree/main/workspaces/testing) | [`@leyyo/grpc-testing`](https://www.npmjs.com/package/@leyyo/grpc-testing) | the shared provider tests on Vitest, a dev dependency of tests only (`x-be-component`). |
| [grpcjs](https://github.com/leyyo-dev/grpc-mono/tree/main/workspaces/grpcjs)   | [`@leyyo/grpc-grpcjs`](https://www.npmjs.com/package/@leyyo/grpc-grpcjs)   | the providers on `@grpc/grpc-js` (`x-be-component`).                                    |
| [connect](https://github.com/leyyo-dev/grpc-mono/tree/main/workspaces/connect) | [`@leyyo/grpc-connect`](https://www.npmjs.com/package/@leyyo/grpc-connect) | the providers on Connect-ES (`x-be-component`).                                         |
| [web](https://github.com/leyyo-dev/grpc-mono/tree/main/workspaces/web)         | [`@leyyo/grpc-web`](https://www.npmjs.com/package/@leyyo/grpc-web)         | gRPC-Web for browsers on the port of the HTTP server (`x-be-component`).                |

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
