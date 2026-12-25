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

                                                              ░██
                                                              ░██
 ░███████  ░███████ ░████████ ░████████  ░███████  ░███████░████████
░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██  ░██
░██       ░██    ░██░██    ░██░██    ░██░█████████░██         ░██
░██    ░██░██    ░██░██    ░██░██    ░██░██       ░██    ░██  ░██
 ░███████  ░███████ ░██    ░██░██    ░██ ░███████  ░███████    ░████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 grpc
🟩 connect
🟩 provider
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (@connectrpc/connect-node).

# @leyyo/grpc-connect

Connect-ES serves the controllers of `@leyyo/grpc` on a port of its own (gRPC, gRPC-Web and the
Connect protocol over HTTP/2) and sends the calls of its clients over gRPC.

```ts
ConnectServerProvider.create().connect({ grpcWeb: false }).grpc({ port: 50052 }).attach();
ConnectClientProvider.create().client({ timeoutMs: 5_000 }).attach();
```

`.connect(...)` takes the options of Connect's Node adapter (server) or gRPC transport (client);
`readMaxBytes` and `writeMaxBytes` are Leyyo's and overridden. `idleTimeoutMs` (Leyyo's, 300 000
by default, `0` turns it off) closes an HTTP/2 connection without any activity for that long, so
connections left open do not pile up; a server stream silent for longer is cut too. On the client,
`pingIntervalMs`, `pingTimeoutMs`, `pingIdleConnection`, `idleConnectionTimeoutMs`,
`connectTimeoutMs` and `nodeOptions` reach the connection (**Behaviour change (2026-12-25):** they
were ignored before); `keepAliveMs` of `@leyyo/grpc` is the common name of the first. `@connectrpc/connect` and
`@connectrpc/connect-node` are re-exported as `connect` and `connectNode`.
