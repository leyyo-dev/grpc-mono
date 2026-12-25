import { BaseError, callDeadline } from '@leyyo/core';
import { GrpcCallerGoneError } from './grpc-caller-gone.error.ts';
import type { GrpcInbound } from './provider.ts';

/** A handler that works for the caller (`ctx.$leyyo`): told why its calls end. */
export interface RunningCall {
  abort(reason: BaseError): void;
}

/**
 * Whether the caller of one call still waits: ends the outgoing calls of its running handlers
 * (`ctx.signal`) when the client cancelled or the deadline passed, never when the server cut the
 * call because it stops (`GrpcInbound.isServerCut`). Made in the context of the call, whose deadline
 * it reads. The handlers are kept and aborted here instead of following the signal of the call:
 * `follow` never takes its listener off, so each request of a long bidi stream would leave one.
 */
export class CallerWatch {
  private readonly _running = new Set<RunningCall>();
  private readonly _deadline = callDeadline.signal;
  private _reason: BaseError | undefined;

  constructor(private readonly _inbound: GrpcInbound) {
    // The deadline first: the signal of the call aborts at it too, without saying why.
    this._deadline?.addEventListener('abort', this._onDeadline, { once: true });
    _inbound.signal.addEventListener('abort', this._onCancel, { once: true });
    if (this._deadline?.aborted === true) {
      this._onDeadline();
    } else if (_inbound.signal.aborted) {
      this._onCancel();
    }
  }

  /** Tells `call` when the caller is gone, at once when it is; `release` ends it. */
  follow(call: RunningCall): void {
    if (this._reason === undefined) {
      this._running.add(call);
    } else {
      call.abort(this._reason);
    }
  }

  /** `call` ended: nothing reaches it any more. */
  release(call: RunningCall): void {
    this._running.delete(call);
  }

  /** The call ended: takes the listeners off. */
  end(): void {
    this._deadline?.removeEventListener('abort', this._onDeadline);
    this._inbound.signal.removeEventListener('abort', this._onCancel);
    this._running.clear();
  }

  private readonly _onDeadline = (): void => {
    this._cut(BaseError.cast(this._deadline?.reason));
  };

  private readonly _onCancel = (): void => {
    const { deadline, isServerCut } = this._inbound;
    // Past the deadline the signal of the deadline tells the reason, now or in a moment.
    if (isServerCut?.() !== true && (deadline === undefined || Date.now() < deadline.getTime())) {
      this._cut(new GrpcCallerGoneError());
    }
  };

  private _cut(reason: BaseError): void {
    this._reason ??= reason;
    for (const call of this._running) {
      call.abort(this._reason);
    }
    this._running.clear();
  }
}
