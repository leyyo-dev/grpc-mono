import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';

describe('package', () => {
  test('[grpc-t127] loads', async () => {
    assert.notEqual(await import('@leyyo/grpc-grpcjs'), undefined);
  });
});
