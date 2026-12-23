import { testResets } from '@leyyo/core';
import type { GrpcServerProvider } from './provider.ts';

/**
 * Tells the gRPC server host of a server attached after its ready hook mounted (inside a ready
 * hook that runs after it, or while the application runs), so it is mounted and listens too
 * (record-39). Internal to `@leyyo/grpc`.
 */
export interface GrpcServerAttachWatch {
  /** Sets who is told of a server attached from now on; the host, at its ready hook. */
  watch(listener: (server: GrpcServerProvider) => void): void;
  /** Ends the watch; the host as it closes the server. */
  unwatch(): void;
  /** Tells the listener of an attached server; the area calls it. Nothing without a listener. */
  added(server: GrpcServerProvider): void;
}

class GrpcServerAttachWatchImpl implements GrpcServerAttachWatch {
  private _listener: ((server: GrpcServerProvider) => void) | undefined;

  watch(listener: (server: GrpcServerProvider) => void): void {
    this._listener = listener;
  }

  unwatch(): void {
    this._listener = undefined;
  }

  added(server: GrpcServerProvider): void {
    this._listener?.(server);
  }
}

/** The watch of a server attached after `GrpcServerHost` mounted. */
export const grpcServerAttachWatch: GrpcServerAttachWatch = new GrpcServerAttachWatchImpl();

// Back to the start in a test: a host of an earlier test never mounts what a later one attaches.
testResets.register('leyyo.grpc.server-attach-watch', () => {
  grpcServerAttachWatch.unwatch();
});
