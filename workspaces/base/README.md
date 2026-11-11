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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

# @leyyo/grpc

gRPC of the Leyyo platform for Node.js: the `grpc-server` and `grpc-client` areas, the base of
their providers, the controllers, the clients and the errors. Contracts are `.proto` files; the
code is generated from them with protobuf-es (`@bufbuild/protobuf` is a peer dependency). Attach
one provider of each area: `@leyyo/grpc-grpcjs` or `@leyyo/grpc-connect`.

```ts
@GrpcController(OrderService)
export class OrderGrpc {
  @GrpcMethod('getOrder')
  getOrder(input: GetOrderRequest, ctx: HandlerContext): Promise<MessageInitShape<typeof OrderSchema>> {
    const { metadata, signal } = ctx.get(GRPC_CALL);
    ...
  }

  @GrpcMethod('watchOrders')
  async *watch(input: WatchRequest): AsyncIterable<MessageInitShape<typeof OrderSchema>> { ... }
}

const orders = GrpcClient.create('orders').service(OrderService).target('orders:50051').attach();
const order = await orders.call('getOrder', { orderId: 7n });
for await (const changed of orders.callServerStream('watchOrders', { userId })) { ... }
```

`GrpcServerHost` mounts the controllers and listens when the application gets ready, and waits
for the running calls when it drains. Errors travel by their name, as a `google.rpc.ErrorInfo`. Every call writes its call fields
(`grpcCall`: service, method, type, status) into the context.
Providers run the shared tests of `@leyyo/grpc/testing` (`grpcSuite`). The design is in
`docs/design.md` of the repository.

## TLS

Inside the cluster calls are plaintext. A call that leaves it gives the client `tls`: `true`
checks the server against the system's CAs, options give own CAs, a client certificate for
mutual TLS, or the name the server certificate carries. Every value is PEM text from a secret.

```ts
GrpcClient.create('payments')
  .service(PaymentService)
  .target('payments.example.com:443')
  .options({ tls: { ca: secret.paymentsCa, cert: secret.clientCrt, key: secret.clientKey } })
  .attach();
```

A server that takes calls from outside (no Ingress or mesh ends TLS before it) gives its
certificate and key, and `ca` with `isClientCertRequired: true` for mutual TLS:
`GrpcJsServerProvider.create().grpc({ tls: { cert, key } })`. Wrong combinations are the developer
error `leyyo.grpc.invalid-tls`. `grpcTestTls()` of `@leyyo/grpc/testing` makes throwaway
certificates for tests (with `openssl`).

## Health and metrics

Every server answers the standard health protocol, `grpc.health.v1.Health` (`Check` and `Watch`),
on its own port, so Kubernetes probes it with `grpc:`. The service `""` is the whole server; a
named service is answered for the services the server mounts, `NOT_FOUND` (`Watch`:
`SERVICE_UNKNOWN`) for the others. `.grpc({ health: false })` leaves it out.

| Readiness report of `@leyyo/app-infra` | Status        |
| -------------------------------------- | ------------- |
| `UP`, `DEGRADED`                       | `SERVING`     |
| `DOWN`, shutting down, no report       | `NOT_SERVING` |
| `@leyyo/app-infra` not imported        | `SERVING`     |

Once the server starts to close, every status is `NOT_SERVING`; `Watch` sends it and ends, and
looks at the status every 5 s until then.

```yaml
readinessProbe:
  grpc: { port: 50051 }
livenessProbe:
  grpc: { port: 50051 }
```

When the application has imported `@leyyo/app-infra`, `GrpcServerHost` gives the health service
its readiness report and `grpcMetrics` measures the calls on the metrics endpoint. A call is
counted once when it ends, a stream when its last message is sent; the health service's own calls
are not counted.

| Metric                         | Labels                                     |
| ------------------------------ | ------------------------------------------ |
| `grpc_server_handled_total`    | `grpc_service`, `grpc_method`, `grpc_code` |
| `grpc_server_handling_seconds` | `grpc_service`, `grpc_method`              |

`grpc_service` is the full name (`orders.v1.OrderService`), `grpc_method` the method as the
`.proto` names it (`GetOrder`), `grpc_code` the name of the status code (`OK`, `NOT_FOUND`,
`INVALID_ARGUMENT`, ...). The labels carry the `grpc_` prefix because `@leyyo/app-infra` adds
`service` (the application) to every metric. Without `@leyyo/app-infra` nothing is measured.

## Server reflection

`.grpc({ reflection: true })` serves the standard reflection protocol (`grpc.reflection.v1` and
the older `v1alpha`), so `grpcurl` and Postman list the services and read their schemas without
the `.proto` files: `grpcurl -plaintext localhost:50051 list`. It is off by default, as it shows
the whole schema to whoever reaches the port; turn it on where only people of the team reach it.
Extensions (proto2) are not reflected.

## Call endpoints on the hub

The server and the clients report their methods with `callEndpointTool` of `@leyyo/core`, on the
hub's area `calls` (`grpc.endpoint-declared`, `grpc.endpoint-observed`), so the central
application draws who calls whom. The target is always the method's template,
`orders.v1.OrderService/GetOrder`, never an address; `tech` is the library of the provider
(`grpc-js`, `connect`).

- Server: every method a controller serves is declared when it is mounted (`role: 'server'`); the
  built-in health service is not.
- Client: every method of a client's service is declared when the client is attached, or at the
  start when the provider comes later (`role: 'client'`, `source`: the client's name).
- `remote` of a client's endpoints is the service it calls: the `remote` option
  (`.options({ remote: 'order-service' })`), or else the first label of the target's host when the
  host is a name (`order-service` from `order-service.orders.svc.cluster.local:50051` or
  `order-service:50051`). An IP address or `localhost` names no service, so `remote` is left out.
- The first call a method serves or makes reports it as observed; every call after it is one
  boolean write. Metadata only: counts and durations are in the metrics.
