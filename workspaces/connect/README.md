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

# @leyyo/grpc-connect

Connect-ES serves the controllers of `@leyyo/grpc` on a port of its own (gRPC, gRPC-Web and the
Connect protocol over HTTP/2) and sends the calls of its clients over gRPC.

```ts
ConnectServerProvider.create().connect({ grpcWeb: false }).grpc({ port: 50051 }).attach();
ConnectClientProvider.create().client({ timeoutMs: 5_000 }).attach();
```

`.connect(...)` takes the options of Connect's Node adapter (server) or gRPC transport (client);
`readMaxBytes` and `writeMaxBytes` are Leyyo's and overridden. `@connectrpc/connect` and
`@connectrpc/connect-node` are re-exported as `connect` and `connectNode`.
