import { DeveloperError } from '@leyyo/core';

/**
 * TLS of a gRPC connection, as PEM text (read from a secret, never from a file path in code).
 * A client of a call that leaves the cluster gives `true` (the system's CAs) or these options; a
 * server that takes calls from outside gives its certificate and key.
 */
export interface GrpcTls {
  /** The CA certificates the other side's certificate is checked against; the system's without it. */
  readonly ca?: string;
  /** The own certificate chain: the server's, or a client's for mutual TLS (with `key`). */
  readonly cert?: string;
  /** The private key of `cert`. */
  readonly key?: string;
  /** A client's: the name the server's certificate must carry, when it is not the target's host. */
  readonly serverName?: string;
  /** A server's: requires a client certificate signed by `ca` (mutual TLS). */
  readonly isClientCertRequired?: boolean;
}

/** Checks the TLS options of a client or a server. */
export interface GrpcTlsTool {
  /**
   * Checks the options of one side.
   * @throws {DeveloperError} `leyyo.grpc.invalid-tls`.
   */
  check(tls: GrpcTls, side: 'client' | 'server'): void;
}

class GrpcTlsToolImpl implements GrpcTlsTool {
  check(tls: GrpcTls, side: 'client' | 'server'): void {
    if ((tls.cert === undefined) !== (tls.key === undefined)) {
      throw new DeveloperError(
        'leyyo.grpc.invalid-tls',
        `The TLS options of a gRPC ${side}: cert and key go together`,
        {
          side,
          hint: 'A certificate is shown with its private key; one without the other cannot be used.',
          fix: 'Give both from the same secret: { cert: secret.tlsCrt, key: secret.tlsKey }, or neither.',
        },
      );
    }
    if (side === 'server' && tls.cert === undefined) {
      throw new DeveloperError(
        'leyyo.grpc.invalid-tls',
        `The TLS options of a gRPC ${side}: a server needs its certificate and key`,
        {
          side,
          hint: 'A TLS server shows its certificate to every client; without one it cannot take a TLS call.',
          fix: 'Give them from a secret: .grpc({ tls: { cert: secret.tlsCrt, key: secret.tlsKey } }), or leave tls out when TLS ends before the service (an Ingress, a mesh).',
        },
      );
    }
    if (side === 'server' && tls.serverName !== undefined) {
      throw new DeveloperError(
        'leyyo.grpc.invalid-tls',
        `The TLS options of a gRPC ${side}: serverName is an option of a client`,
        {
          side,
          hint: 'serverName is the name a client expects in the server certificate; a server has no use for it.',
          fix: 'Remove serverName from the server options; give it to the client that calls this server.',
        },
      );
    }
    if (side === 'client' && tls.isClientCertRequired !== undefined) {
      throw new DeveloperError(
        'leyyo.grpc.invalid-tls',
        `The TLS options of a gRPC ${side}: isClientCertRequired is an option of a server`,
        {
          side,
          hint: 'Only a server asks its clients for a certificate; a client shows one with cert and key.',
          fix: 'Remove isClientCertRequired from the client options; give the client cert and key for mutual TLS.',
        },
      );
    }
    if (tls.isClientCertRequired === true && tls.ca === undefined) {
      throw new DeveloperError(
        'leyyo.grpc.invalid-tls',
        `The TLS options of a gRPC ${side}: mutual TLS needs the ca of the client certificates`,
        {
          side,
          hint: 'A server that requires client certificates checks them against ca; without it no client could be trusted.',
          fix: 'Give the CA that signs the client certificates: { cert, key, ca: secret.clientCa, isClientCertRequired: true }.',
        },
      );
    }
  }
}

/** Checks the TLS options of a gRPC client or server. */
export const grpcTlsTool: GrpcTlsTool = new GrpcTlsToolImpl();
