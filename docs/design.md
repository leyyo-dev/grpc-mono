# Design

gRPC for the Leyyo platform: the `grpc-server` and `grpc-client` areas of the leyyo `prv` rules,
their base package and their providers. Decided on 2026-11-06.

## Packages

| Folder               | Package               | Role                                                                              |
| -------------------- | --------------------- | --------------------------------------------------------------------------------- |
| `workspaces/base`    | `@leyyo/grpc`         | both areas, handlers, server, clients, errors, the suite's service and controller |
| `workspaces/testing` | `@leyyo/grpc-testing` | `grpcSuite`, on Vitest (a dev dependency)                                         |
| `workspaces/grpcjs`  | `@leyyo/grpc-grpcjs`  | `GrpcJsServerProvider`, `GrpcJsClientProvider`                                    |
| `workspaces/connect` | `@leyyo/grpc-connect` | `ConnectServerProvider`, `ConnectClientProvider`                                  |
| `workspaces/web`     | `@leyyo/grpc-web`     | `grpcWeb`, `GrpcWebHost`: gRPC-Web on the HTTP server                             |

- Two areas, like HTTP (`http-server` of leyyo/server-mono, `http-client` of leyyo/http-mono):
  `grpc-server` takes calls in, `grpc-client` sends them. Both live in this repository, so the
  server and the client share one wire contract (metadata, errors) and test each other.
- The package prefix is `grpc-` for both areas. A technology has one package holding its
  provider of each area (prv.2.2: `<Tech><Area>Provider`, since the technology serves two areas).
- Two providers that differ (prv.4.1): `@grpc/grpc-js` is the official library with its own
  HTTP/2 server; Connect-ES (`@connectrpc/connect-node`) speaks gRPC, gRPC-Web and the Connect
  protocol on `node:http2`. The base classes are shaped by neither.
- The folder of grpc-js is `grpcjs`: `js` and `node` are the reserved roles of `mon.2.10` and
  `mon.2.11`.

## Own port

gRPC needs HTTP/2; the `http-server` area runs on `node:http` (HTTP/1.1). The `grpc-server` area
therefore listens on a port of its own and does not require `http-server`; a service may run
both, on two ports (8040 for HTTP, 50052 for gRPC by default; 50051, gRPC's usual port, was the
default until 2026-11-16 and is taken by the local Weaviate container).

## Proto-first

Services may be called from other languages, so the `.proto` files are the contract, not the
TypeScript code. A second way came later, code first (below): the contract is written in
TypeScript and its `.proto` is generated from it, so other languages still get a `.proto`.

- Messages and services are generated from the `.proto` files with `buf generate` and
  `protoc-gen-es` (protobuf-es v2): plain TypeScript types and runtime descriptors (`GenService`,
  `GenMessage`).
- `@leyyo/grpc` builds on these descriptors only. Both providers take them: Connect natively,
  grpc-js through a service definition built from them (its paths and the `toBinary` /
  `fromBinary` of each message), so no `@grpc/proto-loader` and no `grpc-tools`.
- `@bufbuild/protobuf`, the runtime of the generated code, is a peer dependency of `@leyyo/grpc`
  and of every provider: the application installs it once, for its generated code and for them.
- The `.proto` files of a service are in its monorepo, next to its types (see "Decided").
- This repository's own `.proto` files are in `workspaces/base/proto`: the wire shapes of
  `google.rpc.Status` and `google.rpc.ErrorInfo` and the service of the shared tests;
  `npm run x:proto` in `workspaces/base` generates `src/gen` from them. Generated code is not
  linted, formatted or checked by knip.

## Setup

```ts
GrpcJsServerProvider.create()
  .grpcJs({ 'grpc.max_concurrent_streams': 100 })
  .grpc({ port: 50052 })
  .attach();
GrpcJsClientProvider.create().grpcJs({}).client({ timeoutMs: 5_000 }).attach();
// or
ConnectServerProvider.create().connect({}).grpc({ port: 50052 }).attach();
ConnectClientProvider.create().connect({}).client({ timeoutMs: 5_000 }).attach();
```

The grpc-js method is `.grpcJs(...)`, Connect's `.connect(...)`; the server area's method is
`.grpc(...)` (like `.http(...)`), the client area's `.client(...)` (like `http-client`).

Leyyo options of `.grpc(...)`, the same type for every server provider:

| Option                   | Default   | Meaning                                      |
| ------------------------ | --------- | -------------------------------------------- |
| `port`                   | 50052     | 0 picks a free port                          |
| `host`                   | `0.0.0.0` |                                              |
| `maxReceiveMessageBytes` | 4 MB      | a larger message is `RESOURCE_EXHAUSTED`     |
| `maxSendMessageBytes`    | 4 MB      |                                              |
| `drainTimeoutMs`         | 10 000    | closing waits this long for running calls    |
| `isBaggageTrusted`       | unset     | read the callers' W3C `baggage` (2026-11-15) |
| `tls`                    | unset     | TLS or mutual TLS of the server (below)      |
| `health`                 | `true`    | serve `grpc.health.v1.Health`                |
| `reflection`             | `false`   | serve server reflection                      |

`isBaggageTrusted` decides whether a caller can set the context fields marked `propagate`
(tenant, flags, locale) through `baggage`; an internal server whose callers are other services
turns it on. The transport's own setting wins; without one `PROPAGATION_TRUSTED_KINDS` of
`@leyyo/core` decides for the `grpc` kind (none by default; common todo [69], 2026-11-20). The
server reads the metadata with `propagation.fromInbound` and never decides itself. The trace
context is read either way. A transport on another port decides for its own calls
(`GrpcInbound.isBaggageTrusted`): gRPC-Web on the HTTP server takes the HTTP server's answer
(its `isBaggageTrusted`, else the core's rule for the `http` kind), as its routes do.

Inside the cluster calls are plaintext (a mesh adds TLS). A call that leaves it gives the client
`tls` (`true`, or own CAs, a client certificate for mutual TLS, the server's name), and a server
that takes calls from outside gives `.grpc({ tls: { cert, key } })`, with `ca` and
`isClientCertRequired: true` for mutual TLS; wrong combinations are the developer error
`leyyo.grpc.invalid-tls` ("TLS" in the README of `@leyyo/grpc`).

Leyyo options of `.client(...)`: `timeoutMs`, the deadline of a call that gives none, and
`keepAliveMs`, when a silent connection is pinged (30 s for an `internal` client, 6 min for an
`external` one by default). `GrpcFailure.isUnsent` is how a driver says that the server surely never
processed a call: only then does `retry` send a method again that is not declared idempotent.
A driver gives a connection lost under a call as `UNAVAILABLE` without `isUnsent`, and `CANCELLED`
only when the caller's signal aborted or the server sent that status: Node.js words a closed
connection as a stream reset with `CANCEL`. A status the server sent is never changed, whatever its
text. Known limit: an answer that began and then ended cleanly without a status is `INTERNAL`, as
the drivers cannot tell a connection closed gracefully from a server that forgot the status.

## Code first

A contract may be a TypeScript class instead of a generated service: `@GrpcApi(name, { numbers })`
with `@Rpc()` methods (`stream: 'server' | 'client' | 'bidi'`), whose `@Input` and `@Output` DTOs
become the messages. `grpcContract.files(Api, numbers)` writes its `.proto` and its numbers module
(`ProtoNumbers`), kept by a test of the `{name}-contracts` package, so a field or value number never
changes and a removed one is `reserved`. A contract served without numbers is the developer error
`leyyo.grpc.contract.no-numbers`. `@GrpcApi(name, { service })` binds a contract to a generated
service of another `.proto` instead. Details: "Code first" in the README of `@leyyo/grpc`.

## Health, reflection and metrics

- Every server answers `grpc.health.v1.Health` (`Check`, `Watch`) on its own port from
  `healthChecks.isReady()` of `@leyyo/core`, so Kubernetes probes it with `grpc:`;
  `.grpc({ health: false })` leaves it out.
- `.grpc({ reflection: true })` serves server reflection (`v1` and `v1alpha`); it is off by default,
  as it shows the whole schema to whoever reaches the port.
- `grpcMetrics` makes `grpc_server_handled_total{grpc_service, grpc_method, grpc_code}` and
  `grpc_server_handling_seconds{grpc_service, grpc_method}` through `metricFactory` of
  `@leyyo/core`; the health service's own calls are not counted. `@leyyo/app-infra` plugs into
  both; `@leyyo/grpc` never depends on it.

## Handlers

```ts
@GrpcController(OrderService) // the generated GenService
export class OrderGrpc {
  @GrpcMethod('createOrder') // unary: a request in, an answer out
  create(input: CreateOrderRequest, ctx: HandlerContext): Promise<MessageInitShape<typeof OrderSchema>> { ... }

  @GrpcMethod('watchOrders') // server streaming: a request in, messages out
  async *watch(input: WatchRequest, ctx: HandlerContext): AsyncIterable<MessageInitShape<typeof OrderSchema>> { ... }

  @GrpcMethod('importLines') // client streaming: requests in, an answer out
  async import(lines: AsyncIterable<Line>): Promise<MessageInitShape<typeof ImportResultSchema>> { ... }

  @GrpcMethod('chat') // bidi: requests in, messages out, at the same time
  async *chat(notes: AsyncIterable<Note>): AsyncIterable<MessageInitShape<typeof NoteSchema>> { ... }
}
```

- `@GrpcController(service)` is the host of the `grpc` context (stereotype `grpc-controller`,
  suffix `grpc`); `@GrpcMethod(name)` its endpoint, named as the method of the descriptor.
  Each method is compiled once with `compileHandler`, so middleware of the `grpc` context
  (security too), output views and duration limits work as in HTTP.
- A method of the service has one handler in the process; a method without one is answered
  with `UNIMPLEMENTED`. A method name that is not in the descriptor stops the start.
- The handler takes the request message as it is and returns the answer, a message or its init
  shape. `compileHandler` turns the answer into plain data (bigints into strings, bytes into
  objects); the server makes the output message of it again with the method's schema
  (`messageTool.restore`).
- Streams (phase 2): a client-streaming or bidi handler takes the requests as an
  `AsyncIterable` (compiled with `streamInput` of @leyyo/core, so a code-first `@Input`, or the
  recorded item of an `AsyncIterable<T>` parameter, checks and converts each request when the
  handler reads it; a bad one fails the call with the error of a
  unary request; a bidi method served `each` is compiled without it, called once per request); a
  server-streaming or bidi handler returns the messages as an `AsyncIterable` (an
  `async function*`). `plan.invoke` of @leyyo/core (4.1.63) gives such a handler's items as
  `result.stream`, each one through the output pipeline (`@Output` is the type of one item), so
  the server makes each a message again (`messageTool.restore`), as for a unary answer. A
  streaming method whose handler returns no stream, or a unary one whose handler returns one,
  fails with `INTERNAL` (`leyyo.grpc.wrong-answer`).
- The stream runs in the call's context and the call ends with it: the core writes the outcome,
  the duration and the failure's log line when the stream finishes, fails or is stopped. The
  messages are pulled one by one, as the provider can write them (back pressure); an error the
  handler throws ends the stream with its failure after the messages that came. When the client
  cancels or the deadline passes, `GRPC_CALL.signal` aborts and the server stops the handler
  (`return`, so its `finally` runs). `grpcCall.status` is written in the call's context when the
  stream ends. The middleware runs once per call, not per message.
- Contexts (the leyyo `ctx` rules): every call runs in a context of kind `grpc`, defined with
  `registry.defineContext('grpc')`, with the correlation id of the call's metadata
  (`correlation-id`, the `Correlation-Id` header of HTTP in gRPC's lower case) or a new one.
- Call fields (`ctx.9`): the rule set `grpcCall` (`leyyo.grpc.GrpcCall`) holds `service`
  (`orders.v1.OrderService`), `method` (`GetOrder`) and `type` (`unary`, `server-stream`,
  `client-stream`, `bidi`), written with one `setAll` when the call starts, and `status`, the gRPC
  status code, written when the call or its stream ends. All are `kinds: ['grpc']`, none
  `propagate`.
- `GRPC_CALL` (a token) holds the running call: `service`, `method`, `path`, `metadata`, `peer`,
  `deadline`, `signal` (aborted when the client cancels or the deadline passes). It is kept in the
  handler context with `ctx.setLocal` (`ctx.6.2`), never in the async local storage; handlers read
  it with `ctx.get(GRPC_CALL)` from their second parameter.
- Lazy controllers (common-1665): `grpcServer.lazy(entry, { service, methods? })` declares a
  controller by the FQN of its class, loaded through `lazyHost` of `@leyyo/core` on its first
  call. The declared methods are routed at start as `LazyServed` (method, FQN, the host); the
  first call loads the class, compiles it as an eager controller (`_compileController`) and checks
  that it serves exactly the declared paths. The service's schema is given at start, never read
  from a record: see "Decided".
- `each` (`GrpcMethodOptions.each`, `@GrpcMethod('chat', { each: true })` or
  `@Rpc({ stream: 'bidi', each: true })`) calls the handler of a bidi method once per request, each
  in a fork of the call's context (`ctx.9.5`); on another kind of method it is the developer error
  `leyyo.grpc.each-not-bidi`.

## Clients

A client of a target service is a plain `GrpcClient` instance of `@leyyo/grpc`, one per target
service, all sending through the `grpc-client` provider (as `HttpClient` of `prv.6.2`), kept in
the `grpcClients` pool by name (prv.6.4):

```ts
const orders = GrpcClient.create('orders')
  .service(OrderService)
  .target('orders-service:50052')
  .options({ timeoutMs: 3_000, metadata: { 'client-name': 'billing' } })
  .attach();
const order = await orders.call('createOrder', input, { signal });
for await (const order of orders.callServerStream('watchOrders', { userId })) { ... }
const result = await orders.callClientStream('importLines', lines); // an AsyncIterable
for await (const note of orders.callBidiStream('chat', notes)) { ... }
// elsewhere: grpcClients.get('orders')
```

A stream's messages come as they arrive; its error is thrown after them, while iterating.
Leaving the loop early cancels the call. The deadline covers the whole call, the stream too:
it is fixed when the call is made (`GrpcCallRequest.deadline`), so a stream whose iteration
starts late keeps it. A client or bidi stream that the server ends first stops sending at once
(also while it waits for `drain`) and gives its `inputs` back (`return()`); `inputs` that throw
cancel the call, which fails with their error as it is, on every provider.

The client sends the context fields marked `propagate` in the W3C `baggage` metadata
(`propagation.toHeaders`; `shouldPropagate`, which follows `shouldSendCorrelationId` when not
given), and the server reads them back into the call's context (`propagation.fromInbound`) when
it trusts its callers: the transport's own setting wins (`isBaggageTrusted`); without one
`PROPAGATION_TRUSTED_KINDS` of `@leyyo/core` decides (none by default).

The client sends the correlation id of the current context and the deadline (the call's
`timeoutMs`, else the client's, else the provider's), opens its channel at its first call and
closes it at shutdown. A failed call throws the error the service answered, revived by its name,
when its class is known here and fits the status (its own HTTP status maps to the gRPC status,
or it is an instance of the HTTP error class of the status), with `durationMs` and `durationKind` added; otherwise (a failure without a Leyyo error,
or one whose class is unknown here or does not fit) it is `GrpcClientTimeoutError`
(`DEADLINE_EXCEEDED`), `GrpcClientCanceledError` (`CANCELLED`), `GrpcClientNetworkError`
(`UNAVAILABLE` without a Leyyo error: the server was not reached) or the HTTP error class of the
status (`UNAVAILABLE` → `ServiceUnavailableError`, `UNIMPLEMENTED` → `NotImplementedError`, ...).
Several HTTP statuses share one gRPC status (400 and 422 are both `INVALID_ARGUMENT`, 413 and 429
both `RESOURCE_EXHAUSTED`), so the class of the status alone is not enough: a `ValidationError`
(422) would come back as a `BadRequestError`; the error's own status decides, as `reviveError`
does for an HTTP answer.
Details that cannot be read (`grpc-status-details-bin` that is no `google.rpc.Status`) are left
out; the status still says what failed.

A call made in a handler of a gRPC call ends with it: its deadline is never later than the
handler's call's (`GrpcCall.deadline`) and the handler's call's signal cancels it, so a caller
that stopped waiting stops the calls below it too. The server keeps the deadline and the signal
in the call's context for the client.

The other outgoing calls (HTTP) take the handler's `ctx.signal`, which ends with the caller but not
with a stop of the server (the user's decision, 2026-12-25: a deploy must not cut a payment in
flight). The providers tell the two apart with `GrpcInbound.isServerCut`, set just before they cut
the connections past the drain time (`forceShutdown` of grpc-js, `destroy` of the HTTP/2 sessions).
`CallerWatch` aborts the running handler contexts itself: `follow` of the core never takes its
listener off, so each request of a long bidi stream (`each`) would leave one (grpc-t221 to grpc-t225).

A client-streaming or bidi call whose requests (`inputs`) throw is cancelled and fails with that
error as it is, on every provider. A call the server fails while its requests still come fails with
the server's error, revived like a unary one; the requests are given back (their `return()`).

## Errors

Errors are told apart by their name only, never by a code (`err.1.1`). gRPC's status code is a
wire field, like the HTTP status; it is derived from the error, never chosen per case:

- The status comes from the error's HTTP status: 400 `INVALID_ARGUMENT`, 401 `UNAUTHENTICATED`,
  403 `PERMISSION_DENIED`, 404 `NOT_FOUND`, 409 `ALREADY_EXISTS`, 412 `FAILED_PRECONDITION`,
  413 `RESOURCE_EXHAUSTED`, 422 `INVALID_ARGUMENT`, 429 `RESOURCE_EXHAUSTED`, 499 `CANCELLED`,
  501 `UNIMPLEMENTED`, 503 `UNAVAILABLE`, 504 `DEADLINE_EXCEEDED`, any other 4xx
  `FAILED_PRECONDITION`, the rest `INTERNAL`.
- The error itself travels in `grpc-status-details-bin` as a `google.rpc.Status` whose details
  are `google.rpc.ErrorInfo`: `reason` is the name `toPublicJSON` gives the error (the FQN of a
  class that has one, `leyyo.grpc.GrpcClientTimeoutError`, else the class name), `domain` is
  `leyyo`, `metadata` its params: strings as they are, every other value as JSON, the keys of
  those listed in `$json` (`"orderId,lines"`). A `MultipleError` adds one `ErrorInfo` per item,
  whose message is in `$message` (the status message is the `MultipleError`'s own); only the
  first level of items travels. Other languages read the name the standard way; Leyyo clients
  revive the class from it.
- The status message is the error's message; developer errors and unknown errors go out as
  `INTERNAL` without their details, as in HTTP.
- `GrpcClientCanceledError` has no status: 499 is no standard HTTP status, so `@leyyo/core` has
  no class for it and an error never sets `$status` itself (leyyo rules `err.1.9`, `err.4.10`),
  as `HttpClientCanceledError` of leyyo/http-mono. One that escapes a handler is a 500
  (`INTERNAL`). The 499 row of the table maps an error that carries a 499 it received.

## Lifecycle

`GrpcServerHost` mounts the controllers of its application's container (`containerOf(this)`, as
the HTTP server, the broker listeners and the scheduler do; `grpcServer.mount()` by hand takes the
global container) on `@OnReady` and starts listening; on `@OnDrain` it
stops taking calls and waits for the running ones (grpc-js `tryShutdown`, Connect closing its
HTTP/2 sessions), then forces the rest closed.

### A server attached after the host mounted (2026-12-23, record-39)

Decided by the agent that did the todo item, not by the user yet.

`GrpcServerHost` has no bootstrap hook: it mounts at `ready` and listens at `serve`, so a server
attached in any bootstrap hook, or in a ready hook that says `before: [GrpcServerHost]`, is found
(grpc-t194, grpc-t198). The trap of record-39 was one stage later: a server attached after the
host's ready hook (inside a ready hook that runs after it, or while the application runs) was
never mounted and never listened, without a word. It only happens to an application without
`@GrpcController` classes (a server of the health service, and of reflection, alone): with
controllers and no server the host's mount had already refused the start (`leyyo.grpc.no-server`).

1. **It joins, it is not refused.** Nothing was handed to another provider that a late one would
   miss: the application has no controllers, and the health and reflection services are added by
   the mount it gets. A refusal would only move the attach line of a working setup.
2. **The watch.** `onAttach` of the area (`provider.defineArea`) tells `grpcServerAttachWatch`
   (`src/server/attach-watch.ts`, internal), watched from the host's ready hook until its stop,
   forgotten by `testResets`. The area holds one server, so the watch is told only when none was
   attached in time: one mount and one listen, never two (grpc-t198).
3. **`_startLate`** runs in the attach: `grpcServer.mount` with the host's container; what it
   refuses reaches the caller of `attach()`, and the provider stays in the pool, as the core says
   of a throwing `onAttach`.
4. **The listen keeps its stage.** During the start a late server listens in the host's `serve`
   hook, by the others' rule (no call before the checks of the start passed), and one that cannot
   listen fails the start there with its own error (grpc-t196). So there is no `connectLate` at
   `ready` and `verify`, which the MQTT broker host needs: nothing of a late server runs before
   `serve`. After `serve` it listens at once; a failure is logged as an error (`A gRPC server
attached after the start failed to listen`, grpc-t197) and `grpcServer.listen()` may be called
   again.
5. **No health check of its own.** The host registers none for a server attached in time either:
   the server answers `grpc.health.v1.Health` from `healthChecks` of the core.
6. **Not covered.** `grpcServer.lazy(...)` after the mount is still refused
   (`leyyo.grpc.lazy-after-start`), and a controller class defined after the start is not served.
   The `grpc-client` area has no such trap: the bootstrap hook of `GrpcClientHost` only checks
   the setups (clients without a provider stop the start, `leyyo.grpc.client.no-provider`) and
   opens nothing an attach could miss (not changed here; read, not tested).

### gRPC-Web adds its route at ready (2026-12-23, record-39)

Decided by the agent that did the todo item (by proposal), not by the user yet.

`GrpcWebHost` was the only host that hands a route to the HTTP server with a real bootstrap hook,
so an HTTP server attached in a bootstrap hook that ran after it failed the start with
`leyyo.grpc.web.no-server`, stricter than the document hosts of leyyo/doc-mono. It now mounts at
`@OnReady({ before: [HttpServerHost] })`, as they do: every bootstrap hook is in time (grpc-t128).
Nothing in `grpcWeb.mount` needed the bootstrap stage: it reads the HTTP server's context path and
`GrpcWebConfig` and adds one route with `httpServer.addRoute`; the Connect router is built at the
first call. The order before `HttpServerHost` keeps the route among those the server has when it
mounts and listens. An HTTP server attached after `HttpServerHost` mounted is refused by
leyyo/server-mono itself (`leyyo.http.late-server`), so there is no later moment to serve.

## Tests

`grpcSuite` of `@leyyo/grpc-testing` runs on a real port: the server provider serves the suite's
controller, the client provider calls it through `GrpcClient`, so one run tests both areas. The
test file attaches both providers and the suite's client. Each library runs it with itself, and
`workspaces/connect` runs it across the libraries too (a grpc-js server with the Connect client,
a Connect server with the grpc-js client), so the wire is proved between them. The suite's
service is `SuiteService` of `proto/leyyo/grpc/suite/suite.proto`.

## Decided

- A lazy gRPC controller takes its schema at start from `grpcServer.lazy(entry, { service })`, not
  from a `@Lazy()` record (common-1665, 2026-12-14). The provider must hand the whole service to
  grpc-js or Connect before it listens: the method kinds, the message schemas it decodes and
  encodes, the file descriptors of reflection; a call to a path it was not given never reaches
  the server. A record is JSON that `leyyo extract` reads from literals, and `@GrpcController(...)`
  takes an identifier (the generated `GenService`, or a contract whose messages are built from
  its DTO classes), so the record could carry at most the method names and flags, never the
  schema. Serving a path before its schema is known would need raw-byte routes in both providers
  and a fallback for unknown paths; the schema module is cheap to import (it holds no handler), so
  the application imports it and the class stays lazy. `LAZY_KINDS` of leyyo/cli-mono has no
  `GrpcController` entry: with one, `leyyo extract` would ask for literal `@GrpcController` options,
  which cannot be written.

- The `.proto` files of a service live in its `{name}-contracts`, published with the package, with
  `buf lint` and `buf breaking` in its `npm run check`; no schema registry of Leyyo (2026-11-11,
  leyyo rules `mon.2.2.6`-`9`).
- The input of proto-first services is checked against its protovalidate rules
  (`MessageInvalidError`, `INVALID_ARGUMENT`).
- A client-streaming or bidi method types its requests by the item of its stream: `leyyo extract`
  records `T` of an `AsyncIterable<T>`, `AsyncIterableIterator<T>` or `AsyncGenerator<T>`
  parameter as the method's input, and `compileHandler` of @leyyo/core reads a record of the whole
  stream (written by an older `leyyo extract`) as its item, so an interface types one request as a DTO
  does and no `@Input` is needed. An array parameter is not unwrapped: it is a value, not a stream.
- Call endpoints for a hub attached late (2026-12-23, `@leyyo/core` 2.0.271; taken by the session
  that works the todo, not by the user yet): without a transport of the hub the core keeps no
  endpoint, so `@leyyo/grpc` registers two sources with `callEndpointTool.registerSource`, read
  once when the transport comes. `('grpc', 'server')` is built from the methods the server routes
  by (`_served`, lazy controllers included, the built-in health and reflection services not);
  `('grpc', 'client')` from the clients of `grpcClients` already declared (a client without a
  provider declares itself at the start). Both use the builder `declare` uses; no list is kept
  only for it, and the tech is read from the provider at that moment.
