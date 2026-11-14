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
░██    ░██    ░██ ░███████ ░████████
░██    ░██    ░██░██    ░██░██    ░██
 ░██  ░████  ░██ ░█████████░██    ░██
  ░██░██ ░██░██  ░██       ░███   ░██
   ░███   ░███    ░███████ ░██░█████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

# @leyyo/grpc-web

gRPC-Web for browsers: the gRPC services of `@leyyo/grpc` are answered on the port of the HTTP
server of `@leyyo/server` too, over HTTP/1.1, so a front end calls them through the gateway or the
Ingress like any other route. Connect-ES speaks the protocol (`@leyyo/grpc-connect`).

```ts
import '@leyyo/grpc-web'; // the whole setup: GrpcWebHost adds the route at bootstrap
```

- The route is `POST /{basic-name}/grpc-web/:service/:method`; `GRPC_WEB_PATH` (`grpc-web`) moves
  it. A browser client (Connect-Web's `createGrpcWebTransport`, or grpc-web) takes
  `https://{gateway}/{basic-name}/grpc-web` as its base URL.
- It serves the services the gRPC server mounted, with the same handlers, middleware, errors and
  request checks; a gRPC server provider is attached as usual (`ConnectServerProvider` or
  `GrpcJsServerProvider`).
- The CORS options of the HTTP server allow the headers of gRPC-Web: `content-type`,
  `x-grpc-web`, `x-user-agent` and `grpc-timeout`, and expose `grpc-status` and `grpc-message`.
- A server-streaming method is answered when its stream ends (the HTTP server sends one body: a
  reply of `@leyyo/server` streams text only, never binary frames); client-streaming and bidi
  methods have no form in gRPC-Web.
- The message limits of the gRPC server provider hold here too (`maxReceiveMessageBytes`,
  `maxSendMessageBytes`, 4 MiB each by default): a larger message is `RESOURCE_EXHAUSTED`.
- The caller's address (`ip` of the HTTP request) is the call's peer, so `CALL_REQUEST.ip` has
  it as on the gRPC port.
- The HTTP request of `@leyyo/server` carries no signal of a browser that went away; the handler's
  signal aborts on the deadline the browser gave (`grpc-timeout`) and once the answer is read.
