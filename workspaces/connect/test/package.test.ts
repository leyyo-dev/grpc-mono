import { describe, expect, it } from 'vitest';

describe('[1.1] package', () => {
  it('[1.1.1] loads', async () => {
    await expect(import('@leyyo/grpc-connect')).resolves.toBeDefined();
  });
});
