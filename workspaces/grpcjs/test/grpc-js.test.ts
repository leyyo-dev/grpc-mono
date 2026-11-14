import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { provider } from '@leyyo/core';
import { GrpcClient, GrpcClientProvider, grpcServer } from '@leyyo/grpc';
import { grpcSuite, SuiteService } from '@leyyo/grpc/testing';
import { GrpcJsClientProvider, GrpcJsServerProvider } from '@leyyo/grpc-grpcjs';

grpcSuite(2, {
  server: (options) => GrpcJsServerProvider.create().grpc(options).attach(),
  client: (options) => GrpcJsClientProvider.create().client(options).attach(),
  target: (name, target) => GrpcClient.create(name).service(SuiteService).target(target).attach(),
});

describe('[2.3] the signal of a grpc-js call', () => {
  it('[2.3.1] an aborted signal cancels at once; an ended call leaves no listener', async () => {
    // The server and the client provider of the suite above.
    const channel = provider
      .get(GrpcClientProvider)
      .open(`127.0.0.1:${String(grpcServer.address?.port)}`);
    const method = SuiteService.method.wait;
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const signal = new AbortController().signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (type: string, listener: unknown, options?: unknown): void => {
      added.push(listener);
      add(type, listener as EventListener, options as AddEventListenerOptions);
    };
    signal.removeEventListener = (type: string, listener: unknown): void => {
      removed.push(listener);
      remove(type, listener as EventListener);
    };
    const reply = await channel.unary(method, create(method.input, { ms: 0 }), {
      metadata: {},
      timeoutMs: 5_000,
      signal,
    });
    expect(reply.ok).toBe(true);
    await expect.poll(() => removed).toEqual(added);
    expect(added).toHaveLength(1);
    const startedAt = performance.now();
    const cancelled = await channel.unary(method, create(method.input, { ms: 2_000 }), {
      metadata: {},
      timeoutMs: 5_000,
      signal: AbortSignal.abort(),
    });
    expect(cancelled.ok ? undefined : cancelled.failure.code).toBe(1);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    channel.close();
  });
});
