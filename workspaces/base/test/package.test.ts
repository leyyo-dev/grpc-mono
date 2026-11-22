import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';

describe('package', () => {
  test('[grpc-t76] loads', async () => {
    assert.notEqual(await import('@leyyo/grpc'), undefined);
  });
});
