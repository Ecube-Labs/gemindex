/**
 * Graceful shutdown: close any open browser (so Chrome removes its multi-GB
 * `code_sign_clone` copy) and release the login lock before the process exits.
 */
type Cleanup = () => void | Promise<void>;

const cleanups = new Set<Cleanup>();
const controller = new AbortController();
let cleanupRun: Promise<unknown> | null = null;
let firstExitCode: number | null = null;

/** Aborted once shutdown starts; long-running waits should stop on it. */
export const shutdownSignal: AbortSignal = controller.signal;

/** Registers a cleanup step; returns a function that unregisters it. */
export function onShutdown(fn: Cleanup): () => void {
  cleanups.add(fn);
  return () => cleanups.delete(fn);
}

/**
 * Upper bound for all cleanups. It covers a browser launch in progress (capped at 20 s in
 * browser-login.ts) plus closing it, so the browser is closed by us rather than killed.
 */
const CLEANUP_TIMEOUT_MS = 30_000;

/**
 * Runs every cleanup once, then exits. Later calls (e.g. the auth error raised because the
 * first call aborted the login) wait for the same cleanup and keep the first exit code.
 */
export async function shutdown(exitCode: number): Promise<never> {
  if (!cleanupRun) {
    firstExitCode = exitCode;
    controller.abort();
    // Run in reverse registration order, one at a time: the browser registered after the lock
    // must be fully closed before the lock is released and another process launches it.
    // Drain until empty rather than iterating a snapshot, so a step registered while an
    // earlier one runs (e.g. a browser that finished launching) is still cleaned up.
    const steps = (async () => {
      while (cleanups.size > 0) {
        const fn = [...cleanups].pop()!;
        cleanups.delete(fn);
        await Promise.resolve()
          .then(fn)
          .catch(() => {});
      }
    })();
    cleanupRun = Promise.race([
      steps,
      new Promise((resolve) => setTimeout(resolve, CLEANUP_TIMEOUT_MS).unref()),
    ]);
  }
  await cleanupRun;
  process.exit(firstExitCode ?? exitCode);
}

/**
 * Exits cleanly on SIGINT/SIGTERM/SIGHUP and when the parent (the MCP client) goes away.
 * Parent death is detected by re-parenting instead of reading stdin, because stdin carries
 * MCP messages that must stay unread until the proxy starts.
 */
export function installShutdownHandlers(): void {
  const signals: [NodeJS.Signals, number][] = [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ];
  for (const [signal, code] of signals) {
    process.on(signal, () => void shutdown(code));
  }

  const parentPid = process.ppid;
  setInterval(() => {
    if (process.ppid !== parentPid) void shutdown(0);
  }, 1000).unref();
}
