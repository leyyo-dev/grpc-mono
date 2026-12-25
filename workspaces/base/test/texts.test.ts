import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  GrpcCallerGoneError,
  GrpcClientCanceledError,
  GrpcClientNetworkError,
  GrpcAudienceItems,
  GrpcClientTimeoutError,
  GrpcClientUpstreamError,
  IntegerInvalidError,
  MessageInvalidError,
  TimestampInvalidError,
} from '@leyyo/grpc';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class and every value of a literal has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[grpc-t81] every error class has a text', () => {
    const errors = texts['leyyo.grpc.error'] ?? {};
    const classes = [
      GrpcCallerGoneError,
      GrpcClientCanceledError,
      GrpcClientNetworkError,
      GrpcClientTimeoutError,
      GrpcClientUpstreamError,
      IntegerInvalidError,
      MessageInvalidError,
      TimestampInvalidError,
    ];
    for (const cls of classes) {
      assert.equal(typeof errors[cls.name], 'string', cls.name);
    }
    testMatch.same(Object.keys(errors).sort(), classes.map((c) => c.name).sort());
    const audiences = texts['leyyo.grpc.GrpcAudience'] ?? {};
    testMatch.same(Object.keys(audiences).sort(), [...GrpcAudienceItems].sort());
  });
});
