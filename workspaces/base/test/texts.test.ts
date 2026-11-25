import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  GrpcClientCanceledError,
  GrpcClientNetworkError,
  GrpcClientTimeoutError,
  IntegerInvalidError,
  MessageInvalidError,
  TimestampInvalidError,
} from '@leyyo/grpc';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class has an en text (the leyyo `txt` rule); the package has no literals.
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[grpc-t81] every error class has a text', () => {
    const errors = texts['leyyo.grpc.error'] ?? {};
    const classes = [
      GrpcClientCanceledError,
      GrpcClientNetworkError,
      GrpcClientTimeoutError,
      IntegerInvalidError,
      MessageInvalidError,
      TimestampInvalidError,
    ];
    for (const cls of classes) {
      assert.equal(typeof errors[cls.name], 'string', cls.name);
    }
    testMatch.same(Object.keys(errors).sort(), classes.map((c) => c.name).sort());
  });
});
