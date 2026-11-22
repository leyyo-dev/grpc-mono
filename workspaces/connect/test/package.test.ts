import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';

describe('package', () => {
  test('[grpc-t110] loads', async () => {
    assert.notEqual(await import('@leyyo/grpc-connect'), undefined);
  });
});
