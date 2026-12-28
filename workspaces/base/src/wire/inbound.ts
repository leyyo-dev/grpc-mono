import { token, type Token } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The deadline and the signal of the gRPC call a handler serves. The server keeps them in the
 * call's context, so the calls the handler makes to other services (`GrpcClient`) end with it:
 * never after its deadline, and cancelled with it.
 */
export interface GrpcInboundLimits {
  /** When the caller stops waiting, if it gave a deadline. */
  readonly deadline?: Date;
  /** Aborted when the caller cancels or the deadline passes. */
  readonly signal: AbortSignal;
}

/** The limits of the call being served, in its context; not exported from the package. */
export const GRPC_INBOUND: Token<GrpcInboundLimits> = token<GrpcInboundLimits>(
  FQN.of('InboundLimits'),
);
