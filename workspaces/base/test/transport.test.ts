import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { GrpcClient, grpcClients } from '@leyyo/grpc';
import { SuiteService } from '@leyyo/grpc/testing';

afterEach(() => {
  grpcClients.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
});

/** Loads a config of `environment`. */
function load(environment: string): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: environment })] });
}

describe('transport policy (common-1660)', () => {
  test('[grpc-t171] a plaintext client to a target off loopback is refused at attach in production; with tls it goes', () => {
    load('production');
    assert.equal(
      testTool.codeOf(() =>
        GrpcClient.create('plain').service(SuiteService).target('orders.example:50052').attach(),
      ),
      'leyyo.core.transport.refused',
    );
    assert.equal(
      testTool.codeOf(() =>
        GrpcClient.create('blank')
          .service(SuiteService)
          .target('orders.example:50052')
          .options({ insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
    GrpcClient.create('secure')
      .service(SuiteService)
      .target('orders.example:50052')
      .options({ tls: true })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[grpc-t172] insecure with a reason lets a plaintext client through and lists it, with the credentials of its metadata', () => {
    load('production');
    GrpcClient.create('mesh')
      .service(SuiteService)
      .target('orders.prod.svc:50052')
      .options({
        metadata: { authorization: 'Bearer t' },
        insecure: { reason: 'mTLS by the Istio sidecar' },
      })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      {
        kind: 'grpc',
        name: 'mesh',
        tls: 'none',
        hasCredentials: true,
        reason: 'mTLS by the Istio sidecar',
      },
    ]);
  });

  test('[grpc-t173] a plaintext client to loopback needs no exception', () => {
    load('production');
    for (const [i, target] of ['127.0.0.1:50052', 'localhost:50052', '[::1]:50052'].entries()) {
      GrpcClient.create(`local-${String(i)}`)
        .service(SuiteService)
        .target(target)
        .attach();
    }
    assert.equal(transportPolicy.exceptions().length, 0);
  });
});
