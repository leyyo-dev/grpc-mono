import { describe, expect, it } from 'vitest';
import { create, toBinary } from '@bufbuild/protobuf';
import { grpcStatus } from '@leyyo/grpc';
import { ErrorInfoSchema } from '../src/gen/google/rpc/error_details_pb.ts';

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

describe('[15.2] broken details', () => {
  it('[15.2.1] details that are not a google.rpc.Status give a failure without them; nothing throws', () => {
    const junk = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f, 0x0a, 0x99]);
    expect(grpcStatus.fromStatusBin(14, 'down', junk)).toEqual({
      code: 14,
      message: 'down',
      details: [],
    });
    const broken = {
      code: 9,
      message: 'x',
      details: [
        { type: 'google.rpc.ErrorInfo', value: junk },
        { type: 'google.rpc.LocalizedMessage', value: junk },
      ],
    };
    expect(grpcStatus.errorOf(broken)).toBeUndefined();
    expect(grpcStatus.localeOf(broken)).toBeUndefined();
    // A param listed as JSON whose text is not JSON.
    const info = create(ErrorInfoSchema, {
      reason: 'X',
      domain: 'leyyo',
      metadata: { n: '{', $json: 'n' },
    });
    const value = toBinary(ErrorInfoSchema, info);
    expect(
      grpcStatus.errorOf({ code: 9, message: 'x', details: [{ type: info.$typeName, value }] }),
    ).toBeUndefined();
  });
});

describe('[15.3] params from a remote server', () => {
  it('[15.3.1] keys that are names of every object (__proto__, constructor, prototype) are left out', () => {
    const info = create(ErrorInfoSchema, {
      reason: 'X',
      domain: 'leyyo',
      metadata: {
        ['__proto__']: '{"isAdmin":true}',
        constructor: 'c',
        prototype: 'p',
        orderId: '13',
        $json: '__proto__,orderId',
      },
    });
    const value = toBinary(ErrorInfoSchema, info);
    const error = grpcStatus.errorOf({
      code: 9,
      message: 'x',
      details: [{ type: info.$typeName, value }],
    });
    expect(error?.params).toEqual({ orderId: 13 });
    expect(Object.getPrototypeOf(error?.params)).toBe(Object.prototype);
    expect((error?.params as { isAdmin?: unknown }).isAdmin).toBeUndefined();
    expect(Object.keys(error?.params ?? {})).toEqual(['orderId']);
  });
});
