/** The waits of the package. */
export interface GrpcTimer {
  /** Waits `ms`, or less when `signal` aborts meanwhile; never rejects. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}
class GrpcTimerImpl implements GrpcTimer {
  sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

/** The waits of the package; not exported from it. */
export const grpcTimer: GrpcTimer = new GrpcTimerImpl();
