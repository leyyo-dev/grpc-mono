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

 ░████████░██░████░████████  ░███████ ░██ ░███████
░██    ░██░███    ░██    ░██░██    ░██░██░██
░██    ░██░██     ░██    ░██░██       ░██ ░███████
░██   ░███░██     ░███   ░██░██    ░██░██       ░██
 ░█████░██░██     ░██░█████  ░███████ ░██ ░███████
       ░██        ░██                 ░██
 ░███████         ░██               ░███
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 grpc
🟩 grpc-js
🟩 provider
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (@grpc/grpc-js).

# @leyyo/grpc-grpcjs

`@grpc/grpc-js` serves the controllers of `@leyyo/grpc` on a port of its own and sends the calls
of its clients.

```ts
GrpcJsServerProvider.create().grpc({ port: 50052 }).attach();
GrpcJsClientProvider.create().client({ timeoutMs: 5_000 }).attach();
```

`.grpcJs(...)` takes grpc-js's channel options; `grpc.max_receive_message_length` and
`grpc.max_send_message_length` are Leyyo's and overridden. grpc-js is re-exported as `grpcJs`,
so applications never install it themselves.
