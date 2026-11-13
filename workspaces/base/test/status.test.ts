import { describe, expect, it } from 'vitest';
import { grpcStatus } from '@leyyo/grpc';

describe('[15.1] the failure of an error', () => {
  const locked = {
    name: 'OrderLockedError',
    message: 'Sipariş 13 kilitli',
    params: { orderId: 13 },
  };

  it('[15.1.1] names the locale of its message in a google.rpc.LocalizedMessage', () => {
    const failure = grpcStatus.failureOf(locked, 409, 'tr');
    expect(grpcStatus.localeOf(failure)).toBe('tr');
    expect(grpcStatus.errorOf(failure)).toMatchObject({ name: 'OrderLockedError' });
    expect(failure.details.map((d) => d.type)).toEqual([
      'google.rpc.ErrorInfo',
      'google.rpc.LocalizedMessage',
    ]);
  });

  it('[15.1.2] none without a locale, and never for a hidden server error', () => {
    expect(grpcStatus.localeOf(grpcStatus.failureOf(locked, 409))).toBeUndefined();
    const hidden = { name: 'InternalError', message: 'Internal error', params: {} };
    expect(grpcStatus.localeOf(grpcStatus.failureOf(hidden, 500, 'tr'))).toBeUndefined();
  });
});
