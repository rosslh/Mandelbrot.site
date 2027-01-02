/** Wraps async work so that it runs one call at a time. Calls made meanwhile
 * are dropped except for the latest, which runs next. Unlike a throttle this
 * adapts to how long the work takes: a fast device gets every update it can
 * show, and a slow one never builds up a backlog of outdated ones. */
export function latestOnly<Args extends unknown[]>(
  work: (...args: Args) => Promise<void>,
): { (...args: Args): void; cancel: () => void } {
  let isRunning = false;
  let next: Args | null = null;

  const run = async (args: Args) => {
    isRunning = true;
    try {
      await work(...args);
    } finally {
      isRunning = false;
      if (next) {
        const nextArgs = next;
        next = null;
        void run(nextArgs);
      }
    }
  };

  const call = (...args: Args) => {
    if (isRunning) {
      next = args;
    } else {
      void run(args);
    }
  };
  /** Drops the waiting call. The running one carries on. */
  call.cancel = () => {
    next = null;
  };
  return call;
}
