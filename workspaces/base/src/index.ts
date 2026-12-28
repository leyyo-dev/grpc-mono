// The guard first: a second copy fails before any of its code runs; it imports @leyyo/core, which
// loads the Symbol.metadata polyfill the decorators below need and the call scope the calls run in.
import './leyyo/guard.ts';
import './literals.ts';

// The wire: the gRPC status of errors and the messages of handlers' answers.
export {
  ERROR_DOMAIN,
  type GrpcErrorAnswer,
  type GrpcStatusTool,
  grpcStatus,
  JSON_KEYS,
} from './wire/status.ts';
export type { GrpcDetail, GrpcFailure } from './wire/status.ts';
export { type MessageTool, messageTool } from './wire/message.ts';
export type { GrpcStream } from './wire/stream.ts';

// The server: the grpc-server area, its providers' base, the controllers.
export {
  GrpcServerProvider,
  GrpcServerSetup,
  type GrpcAddress,
  type GrpcInbound,
  type GrpcOutcome,
  type GrpcServerOptions,
  type GrpcServerSetupOptions,
  type GrpcServiceRoute,
} from './server/provider.ts';
export {
  GRPC_CALL,
  GrpcController,
  GrpcMethod,
  type GrpcLazyOptions,
  type GrpcMethodOptions,
  type GrpcServer,
  GrpcServerHost,
  grpcServer,
  type GrpcCall,
} from './server/server.ts';
export { GrpcCallerGoneError } from './server/grpc-caller-gone.error.ts';
export { grpcCall, type GrpcCallFields } from './server/grpc-call.ctx.ts';
export {
  GrpcErrorFilter,
  grpcErrorFilters,
  type GrpcErrorCase,
  type GrpcErrorFilterFunction,
  type GrpcErrorFilters,
} from './server/error-filters.ts';
export { grpcHealth, type GrpcHealth, type GrpcHealthTarget } from './server/health.ts';
export {
  Health,
  HealthCheckResponse_ServingStatus,
  HealthCheckRequestSchema,
  HealthCheckResponseSchema,
  type HealthCheckRequest,
  type HealthCheckResponse,
} from './gen/grpc/health/v1/health_pb.ts';
export {
  ServerReflection,
  ServerReflectionRequestSchema,
  ServerReflectionResponseSchema,
  type ServerReflectionRequest,
  type ServerReflectionResponse,
} from './gen/grpc/reflection/v1/reflection_pb.ts';

// The metrics of the server, measured once a metrics package is plugged into the core.
export { GrpcServerConfig } from './config/grpc-server.config.ts';
export { grpcMetrics, type GrpcMetrics } from './metrics.ts';

// The clients: the grpc-client area, its providers' base, the clients of target services.
export { GrpcClientCanceledError } from './client/errors/grpc-client-canceled.error.ts';
export { GrpcClientNetworkError } from './client/errors/grpc-client-network.error.ts';
export { GrpcClientTimeoutError } from './client/errors/grpc-client-timeout.error.ts';
export { GrpcClientUpstreamError } from './client/errors/grpc-client-upstream.error.ts';
export { GrpcAudienceItems, type GrpcAudience } from './client/grpc-audience.ts';
export {
  GrpcClientProvider,
  GrpcClientSetup,
  type DurationThreshold,
  type GrpcCallRequest,
  type GrpcChannel,
  type GrpcChannelOptions,
  type GrpcClientOptions,
  type GrpcClientSetupOptions,
  type GrpcReply,
} from './client/provider.ts';
export {
  GrpcClient,
  GrpcClientHost,
  grpcClients,
  GrpcTargetSetup,
  type GrpcCallOptions,
  type GrpcClientConfig,
  type GrpcClientPool,
} from './client/client.ts';
export { grpcTlsTool, type GrpcTls, type GrpcTlsTool } from './wire/tls-tool.ts';
export {
  grpcReflection,
  type GrpcReflection,
  type GrpcReflectionTarget,
} from './server/reflection.ts';

// Code first: a contract written in TypeScript, its .proto generated from it.
export {
  GrpcApi,
  grpcApiOf,
  Rpc,
  rpcContract,
  rpcsOf,
  type GrpcApiOptions,
  type GrpcApiSpec,
  type GrpcRpc,
  type RpcOptions,
  type RpcIdempotency,
  type RpcStream,
} from './contract/grpc-api.ts';
export {
  grpcContract,
  type GrpcContract,
  type GrpcContractView,
  type GrpcProtoFiles,
} from './contract/grpc-contract.ts';
export { IntegerInvalidError } from './contract/integer-invalid.error.ts';
export { TimestampInvalidError } from './contract/timestamp-invalid.error.ts';
export type { ProtoNumbers, ProtoNumberSet } from './contract/proto-numbers.ts';
export { grpcValidation, type GrpcValidation, type MessageViolation } from './server/validation.ts';
export { MessageInvalidError } from './server/message-invalid.error.ts';
