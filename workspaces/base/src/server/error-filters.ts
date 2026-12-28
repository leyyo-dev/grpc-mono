import {
  type AnyClass,
  type BaseError,
  builtin,
  type ErrorResponse,
  logger,
  registry,
  testResets,
} from '@leyyo/core';
import type { GrpcFailure } from '../wire/status.ts';
import { FQN } from '../leyyo/namespace.ts';

/** An error to answer on gRPC, as an error filter sees it. */
export interface GrpcErrorCase {
  /** The error as it is: its class, its params (sensitive ones too), its causes. */
  readonly error: BaseError;
  /**
   * The body of the standard answer (`ErrorResponse` of `@leyyo/core`): in the language of the
   * call, hidden behind `leyyo.core.InternalError` for 5xx.
   */
  readonly body: ErrorResponse;
  /**
   * The standard failure: its status code, its message and its details (`google.rpc.ErrorInfo`,
   * `LocalizedMessage`); a filter may answer it with changes: `{ ...standard, message }`.
   */
  readonly standard: GrpcFailure;
}

/**
 * Gives the failure of an error, or `undefined` to let the next filter answer; the standard
 * failure is the last. It runs synchronously after the handler; one that throws is logged and
 * skipped.
 */
export type GrpcErrorFilterFunction = (errorCase: GrpcErrorCase) => GrpcFailure | undefined;

/**
 * The error filters of the gRPC server, as `httpErrorFilters` of `@leyyo/server` are for HTTP: an
 * application changes the answer of an error class on this transport too.
 */
export interface GrpcErrorFilters {
  /** The application's filters, in the order they were added. */
  readonly filters: readonly GrpcErrorFilterFunction[];
  /** Adds a filter for every failure of the server; asked in the order added. */
  add(filter: GrpcErrorFilterFunction): void;
  /** The filters of a method: its own (`@GrpcErrorFilter` on the method), then its controller's. */
  ofMethod(cls: AnyClass, member: string): readonly GrpcErrorFilterFunction[];
  /**
   * The failure of the first filter that gives one, `own` first (a method's), then the
   * application's; the standard failure when none does.
   */
  answer(errorCase: GrpcErrorCase, own?: readonly GrpcErrorFilterFunction[]): GrpcFailure;
  /** Forgets the application's filters. Only for tests. */
  $testReset(): void;
}

const log = logger.named(FQN.of('ErrorFilters'));

const errorFilterDef = builtin(FQN.of('GrpcErrorFilter'), () =>
  registry.define<readonly GrpcErrorFilterFunction[]>({
    fqn: FQN.of('GrpcErrorFilter'),
    targets: ['class', 'method'],
    contexts: ['grpc'],
    tags: ['grpc'],
  }),
);

/**
 * Error filters of a gRPC controller (on the class) or of a method (on the method), asked before
 * the application's (`grpcErrorFilters`): the method's first, then its controller's.
 */
export const GrpcErrorFilter = errorFilterDef.factory((...filters: GrpcErrorFilterFunction[]) =>
  errorFilterDef.decorate(filters),
);

class GrpcErrorFiltersImpl implements GrpcErrorFilters {
  private _filters: GrpcErrorFilterFunction[] = [];
  /** The filters of each method, read from the decorators once (they never change). */
  private readonly _byMethod = new WeakMap<
    AnyClass,
    Map<string, readonly GrpcErrorFilterFunction[]>
  >();

  get filters(): readonly GrpcErrorFilterFunction[] {
    return this._filters;
  }

  add(filter: GrpcErrorFilterFunction): void {
    this._filters.push(filter);
  }

  ofMethod(cls: AnyClass, member: string): readonly GrpcErrorFilterFunction[] {
    const known = this._byMethod.get(cls)?.get(member);
    if (known !== undefined) {
      return known;
    }
    const entries = registry.decoratorsOf(cls, { def: errorFilterDef });
    const of = (isOwn: (m: string | undefined) => boolean): GrpcErrorFilterFunction[] =>
      entries
        .filter((e) => isOwn(e.member))
        .flatMap((e) => e.options as readonly GrpcErrorFilterFunction[]);
    const filters = [...of((m) => m === member), ...of((m) => m === undefined)];
    const members =
      this._byMethod.get(cls) ?? new Map<string, readonly GrpcErrorFilterFunction[]>();
    members.set(member, filters);
    this._byMethod.set(cls, members);
    return filters;
  }

  answer(errorCase: GrpcErrorCase, own: readonly GrpcErrorFilterFunction[] = []): GrpcFailure {
    for (const filter of own.length === 0 ? this._filters : [...own, ...this._filters]) {
      try {
        const failure = filter(errorCase);
        if (failure !== undefined) {
          return failure;
        }
      } catch (e) {
        // Code of the application: a failure never hides the error, the next one answers.
        log.error('a grpc error filter failed and is skipped', e, {
          error: errorCase.body.name,
        });
      }
    }
    return errorCase.standard;
  }

  $testReset(): void {
    this._filters = [];
  }
}

/** The error filters of the gRPC server: `grpcErrorFilters.add(filter)`. */
export const grpcErrorFilters: GrpcErrorFilters = new GrpcErrorFiltersImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.grpc.error-filters', () => {
  grpcErrorFilters.$testReset();
});
