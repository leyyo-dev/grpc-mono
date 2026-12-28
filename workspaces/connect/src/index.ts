// The guard first: a second copy fails before any of its code runs.
import './leyyo/guard.ts';

// Connect-ES serves the controllers and sends the calls of @leyyo/grpc.
export {
  ConnectServerProvider,
  ConnectServerSetup,
  type ConnectServerOptions,
  type ConnectServerSetupOptions,
} from './connect-server.ts';
export { connectServices, type ConnectServices } from './connect-services.ts';
export {
  ConnectClientProvider,
  ConnectClientSetup,
  type ConnectClientOptions,
  type ConnectClientSetupOptions,
} from './connect-client.ts';

// Connect-ES, so applications never install their own copy.
export * as connect from '@connectrpc/connect';
export * as connectNode from '@connectrpc/connect-node';
