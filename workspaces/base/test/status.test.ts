import { beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { errorServices, HIDDEN_ERROR_NAME, reviveError } from '@leyyo/core';
import { testMatch } from '@leyyo/core/testing';
import { create, toBinary } from '@bufbuild/protobuf';
import { grpcStatus } from '@leyyo/grpc';
import type { ErrorInfoSchema as ErrorInfoSchemaOfSource } from '../src/gen/google/rpc/error_details_pb.ts';

// The generated message of `google.rpc.ErrorInfo` is not exported: the tests build wire bytes with
// it, in both modes (it reaches no registry). Loaded at run time, never by a static import.
let ErrorInfoSchema: typeof ErrorInfoSchemaOfSource;

beforeAll(async () => {
  ({ ErrorInfoSchema } = await import('../src/gen/google/rpc/error_details_pb.ts'));
});

describe('the failure of an error', () => {
  const locked = {
    name: 'OrderLockedError',
    message: 'Sipariş 13 kilitli',
    params: { orderId: 13 },
  };

  test('[grpc-t77] names the locale of its message in a google.rpc.LocalizedMessage', () => {
    const failure = grpcStatus.failureOf(locked, 409, 'tr');
    assert.equal(grpcStatus.localeOf(failure), 'tr');
    testMatch.like(grpcStatus.errorOf(failure), { name: 'OrderLockedError' });
    testMatch.same(
      failure.details.map((d) => d.type),
      ['google.rpc.ErrorInfo', 'google.rpc.LocalizedMessage'],
    );
  });

  test('[grpc-t78] none without a locale, and never for a hidden server error', () => {
    assert.equal(grpcStatus.localeOf(grpcStatus.failureOf(locked, 409)), undefined);
    const hidden = { name: HIDDEN_ERROR_NAME, message: 'Internal error', params: {} };
    assert.equal(grpcStatus.localeOf(grpcStatus.failureOf(hidden, 500, 'tr')), undefined);
  });
});

describe('time and services of an error answer', () => {
  test('[grpc-t186] travel in the first ErrorInfo, come back with the error and stay with the revived one (grpc-21)', () => {
    const answer = {
      name: 'OrderLockedError',
      message: 'Order 13 is locked',
      params: { orderId: 13 },
      time: 1765000000000,
      services: ['stock-service', 'order-service'],
    };
    const known = grpcStatus.errorOf(grpcStatus.failureOf(answer, 409));
    testMatch.same(known, answer);
    assert.ok(known !== undefined);
    testMatch.same(errorServices.find(reviveError(known, 409)), ['stock-service', 'order-service']);
    // Never params; an answer without them, or with broken ones, has none.
    const info = create(ErrorInfoSchema, {
      reason: 'X',
      domain: 'leyyo',
      metadata: { $time: 'soon', $services: '[1]' },
    });
    const value = toBinary(ErrorInfoSchema, info);
    testMatch.same(
      grpcStatus.errorOf({ code: 9, message: 'x', details: [{ type: info.$typeName, value }] }),
      { name: 'X', message: 'x', params: {} },
    );
  });
});

describe('the items of a MultipleError', () => {
  test('[grpc-t141] each item comes back with its name, its message and its params', () => {
    const multiple = {
      name: 'leyyo.core.MultipleError',
      message: 'Two orders failed',
      params: {},
      items: [
        { name: 'OrderLockedError', message: 'Order 13 is locked', params: { orderId: 13 } },
        { name: 'leyyo.test.OrderGoneError', message: 'Order 14 is gone', params: { id: '14' } },
      ],
    };
    const failure = grpcStatus.failureOf(multiple, 409);
    testMatch.same(grpcStatus.errorOf(failure), {
      name: 'leyyo.core.MultipleError',
      message: 'Two orders failed',
      params: {},
      items: [
        { name: 'OrderLockedError', message: 'Order 13 is locked', params: { orderId: 13 } },
        { name: 'leyyo.test.OrderGoneError', message: 'Order 14 is gone', params: { id: '14' } },
      ],
    });
  });
});

describe('broken details', () => {
  test('[grpc-t79] details that are not a google.rpc.Status give a failure without them; nothing throws', () => {
    const junk = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f, 0x0a, 0x99]);
    testMatch.same(grpcStatus.fromStatusBin(14, 'down', junk), {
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
    assert.equal(grpcStatus.errorOf(broken), undefined);
    assert.equal(grpcStatus.localeOf(broken), undefined);
    // A param listed as JSON whose text is not JSON keeps its text; the error stays (grpc-17).
    const info = create(ErrorInfoSchema, {
      reason: 'X',
      domain: 'leyyo',
      metadata: { n: '{', m: '[1]', $json: 'n,m' },
    });
    const value = toBinary(ErrorInfoSchema, info);
    testMatch.same(
      grpcStatus.errorOf({ code: 9, message: 'x', details: [{ type: info.$typeName, value }] }),
      { name: 'X', message: 'x', params: { n: '{', m: [1] } },
    );
  });
});

describe('params from a remote server', () => {
  test('[grpc-t80] keys that are names of every object (__proto__, constructor, prototype) are left out', () => {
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
    testMatch.same(error?.params, { orderId: 13 });
    assert.equal(Object.getPrototypeOf(error?.params), Object.prototype);
    assert.equal((error?.params as { isAdmin?: unknown }).isAdmin, undefined);
    testMatch.same(Object.keys(error?.params ?? {}), ['orderId']);
  });
});
