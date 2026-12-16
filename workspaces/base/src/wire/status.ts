import { type ErrorParams, HIDDEN_ERROR_NAMES, type PublicError } from '@leyyo/core';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { AnySchema } from '@bufbuild/protobuf/wkt';
import {
  ErrorInfoSchema,
  LocalizedMessageSchema,
  type ErrorInfo,
} from '../gen/google/rpc/error_details_pb.ts';
import { StatusSchema } from '../gen/google/rpc/status_pb.ts';

/** A detail of a failed call: a packed message, as `google.protobuf.Any` holds it. */
export interface GrpcDetail {
  /** The full name of the message, e.g. `google.rpc.ErrorInfo`. */
  readonly type: string;
  readonly value: Uint8Array;
}

/** A failed call as it travels: the gRPC status code, its message and its details. */
export interface GrpcFailure {
  /** The gRPC status code, 1 (`CANCELLED`) to 16 (`UNAUTHENTICATED`). */
  readonly code: number;
  readonly message: string;
  readonly details: readonly GrpcDetail[];
}

/** The `domain` of the `google.rpc.ErrorInfo` Leyyo sends. */
export const ERROR_DOMAIN = 'leyyo';

/** The `ErrorInfo.metadata` key that lists the params sent as JSON (every one but strings). */
export const JSON_KEYS = '$json';

/**
 * The metadata key of the message of an item of a `MultipleError`: the status message is the
 * error's own, so each item carries its message here; the item's params leave it out.
 */
const ITEM_MESSAGE = '$message';

/**
 * Keys every JavaScript object has; a remote `ErrorInfo.metadata` key with such a name would
 * change the prototype of the params (`__proto__`) or shadow it, so it is left out.
 */
const OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** The gRPC status of an error's HTTP status; the error itself travels as its name. */
const STATUS_TO_CODE: Readonly<Record<number, number>> = {
  400: 3, // INVALID_ARGUMENT
  401: 16, // UNAUTHENTICATED
  403: 7, // PERMISSION_DENIED
  404: 5, // NOT_FOUND
  409: 6, // ALREADY_EXISTS
  412: 9, // FAILED_PRECONDITION
  413: 8, // RESOURCE_EXHAUSTED
  422: 3, // INVALID_ARGUMENT
  429: 8, // RESOURCE_EXHAUSTED
  499: 1, // CANCELLED
  501: 12, // UNIMPLEMENTED
  503: 14, // UNAVAILABLE
  504: 4, // DEADLINE_EXCEEDED
};

/** The HTTP status of a gRPC status, for a failure that carries no Leyyo error. */
const CODE_TO_STATUS: Readonly<Record<number, number>> = {
  1: 499, // CANCELLED
  2: 500, // UNKNOWN
  3: 400, // INVALID_ARGUMENT
  4: 504, // DEADLINE_EXCEEDED
  5: 404, // NOT_FOUND
  6: 409, // ALREADY_EXISTS
  7: 403, // PERMISSION_DENIED
  8: 429, // RESOURCE_EXHAUSTED
  9: 412, // FAILED_PRECONDITION
  10: 409, // ABORTED
  11: 400, // OUT_OF_RANGE
  12: 501, // UNIMPLEMENTED
  13: 500, // INTERNAL
  14: 503, // UNAVAILABLE
  15: 500, // DATA_LOSS
  16: 401, // UNAUTHENTICATED
};

/**
 * The names of the gRPC status codes, by code.
 * @see gRPC Status Codes
 */
const CODE_NAMES: readonly string[] = [
  'OK',
  'CANCELLED',
  'UNKNOWN',
  'INVALID_ARGUMENT',
  'DEADLINE_EXCEEDED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED',
  'FAILED_PRECONDITION',
  'ABORTED',
  'OUT_OF_RANGE',
  'UNIMPLEMENTED',
  'INTERNAL',
  'UNAVAILABLE',
  'DATA_LOSS',
  'UNAUTHENTICATED',
];
/** Turns errors into gRPC failures and back; the error is told apart by its name only. */
export interface GrpcStatusTool {
  /** The name of a gRPC status code, e.g. `NOT_FOUND` for 5; `UNKNOWN` for a code out of range. */
  nameOf(code: number): string;
  /** The gRPC status code of an HTTP status: the table, else 9 for 4xx and 13 for the rest. */
  codeOf(status: number): number;
  /** The HTTP status of a gRPC status code; 500 for an unknown one. */
  statusOf(code: number): number;
  /**
   * The failure of an error answer: the status from the HTTP status, the error as a
   * `google.rpc.ErrorInfo` (its name in `reason`), one more `ErrorInfo` per item of a
   * `MultipleError`. With `locale`, the language its message was written in (the error texts of
   * the call), a `google.rpc.LocalizedMessage` follows, gRPC's `Content-Language`; never for a
   * hidden server error, whose message is no text of the call.
   */
  failureOf(error: PublicError, status: number, locale?: string): GrpcFailure;
  /**
   * The locale of a failure's `google.rpc.LocalizedMessage`; `undefined` without one, or for one
   * whose bytes are not a `LocalizedMessage`.
   */
  localeOf(failure: GrpcFailure): string | undefined;
  /**
   * The Leyyo error a failure carries, or `undefined` when it carries none (another server) or
   * its `ErrorInfo` cannot be read (bytes or params that are broken): the failure then stands for
   * itself, by its status.
   */
  errorOf(failure: GrpcFailure): PublicError | undefined;
  /** The bytes of `grpc-status-details-bin`: a `google.rpc.Status` with the details. */
  toStatusBin(failure: GrpcFailure): Uint8Array;
  /**
   * The failure of a status code, its message and `grpc-status-details-bin`, when given. Never
   * throws: bytes that are not a `google.rpc.Status` (a broken or hostile server) give a failure
   * without details, as if none were sent; the status and the message still say what failed.
   */
  fromStatusBin(code: number, message: string, bin: Uint8Array | undefined): GrpcFailure;
}

class GrpcStatusToolImpl implements GrpcStatusTool {
  nameOf(code: number): string {
    return CODE_NAMES[code] ?? 'UNKNOWN';
  }

  codeOf(status: number): number {
    return STATUS_TO_CODE[status] ?? (status >= 400 && status < 500 ? 9 : 13);
  }

  statusOf(code: number): number {
    return CODE_TO_STATUS[code] ?? 500;
  }

  failureOf(error: PublicError, status: number, locale?: string): GrpcFailure {
    const errors = [error, ...(error.items ?? [])];
    const isLocalized = locale !== undefined && !HIDDEN_ERROR_NAMES.has(error.name);
    return {
      code: this.codeOf(status),
      message: error.message,
      details: [
        ...errors.map((e, index) => ({
          type: ErrorInfoSchema.typeName,
          value: toBinary(ErrorInfoSchema, this._infoOf(e, index > 0)),
        })),
        ...(isLocalized
          ? [
              {
                type: LocalizedMessageSchema.typeName,
                value: toBinary(
                  LocalizedMessageSchema,
                  create(LocalizedMessageSchema, { locale, message: error.message }),
                ),
              },
            ]
          : []),
      ],
    };
  }

  localeOf(failure: GrpcFailure): string | undefined {
    const detail = failure.details.find((d) => d.type === LocalizedMessageSchema.typeName);
    if (detail === undefined) {
      return undefined;
    }
    try {
      return fromBinary(LocalizedMessageSchema, detail.value).locale;
    } catch {
      return undefined;
    }
  }

  errorOf(failure: GrpcFailure): PublicError | undefined {
    try {
      return this._errorOf(failure);
    } catch {
      return undefined;
    }
  }

  /** The Leyyo error a failure carries. */
  private _errorOf(failure: GrpcFailure): PublicError | undefined {
    const infos = failure.details
      .filter((d) => d.type === ErrorInfoSchema.typeName)
      .map((d) => fromBinary(ErrorInfoSchema, d.value))
      .filter((i) => i.domain === ERROR_DOMAIN);
    const [first, ...items] = infos;
    if (first === undefined) {
      return undefined;
    }
    return {
      name: first.reason,
      message: failure.message,
      params: this._paramsOf(first),
      ...(items.length === 0
        ? {}
        : {
            items: items.map((i) => ({
              name: i.reason,
              message: i.metadata[ITEM_MESSAGE] ?? '',
              params: this._paramsOf(i),
            })),
          }),
    };
  }

  toStatusBin(failure: GrpcFailure): Uint8Array {
    return toBinary(
      StatusSchema,
      create(StatusSchema, {
        code: failure.code,
        message: failure.message,
        details: failure.details.map((d) =>
          create(AnySchema, {
            typeUrl: `type.googleapis.com/${d.type}`,
            value: d.value,
          }),
        ),
      }),
    );
  }

  fromStatusBin(code: number, message: string, bin: Uint8Array | undefined): GrpcFailure {
    if (bin === undefined) {
      return { code, message, details: [] };
    }
    let status;
    try {
      status = fromBinary(StatusSchema, bin);
    } catch {
      return { code, message, details: [] };
    }
    return {
      code,
      message,
      details: status.details.map((d) => ({
        type: d.typeUrl.slice(d.typeUrl.lastIndexOf('/') + 1),
        value: d.value,
      })),
    };
  }

  /**
   * Strings as they are, every other value as JSON, listed in `$json`; an item of a
   * `MultipleError` adds its message as `$message`.
   */
  private _infoOf(error: PublicError, isItem: boolean): ErrorInfo {
    const metadata: Record<string, string> = {};
    const asJson: string[] = [];
    for (const [key, value] of Object.entries(error.params)) {
      if (value === undefined) {
        continue;
      }
      if (typeof value === 'string') {
        metadata[key] = value;
      } else {
        metadata[key] = JSON.stringify(value);
        asJson.push(key);
      }
    }
    if (asJson.length > 0) {
      metadata[JSON_KEYS] = asJson.join(',');
    }
    if (isItem) {
      metadata[ITEM_MESSAGE] = error.message;
    }
    return create(ErrorInfoSchema, { reason: error.name, domain: ERROR_DOMAIN, metadata });
  }

  private _paramsOf(info: ErrorInfo): ErrorParams {
    const asJson = new Set((info.metadata[JSON_KEYS] ?? '').split(',').filter((k) => k !== ''));
    const params: ErrorParams = {};
    for (const [key, value] of Object.entries(info.metadata)) {
      if (key !== JSON_KEYS && key !== ITEM_MESSAGE && !OBJECT_KEYS.has(key)) {
        params[key] = asJson.has(key) ? this._json(value) : value;
      }
    }
    return params;
  }

  /**
   * A param the remote listed as JSON: its value, or its text as it came when it is not JSON, so
   * one bad param never costs the whole error (grpc-17).
   */
  private _json(text: string): unknown {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
}

/** Turns errors into gRPC failures and back: `grpcStatus.failureOf(error, 404)`. */
export const grpcStatus: GrpcStatusTool = new GrpcStatusToolImpl();
