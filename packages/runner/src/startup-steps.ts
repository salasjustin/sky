/** How long a startup step may take before the run is told, as an event. */
export const SLOW_STEP_MS = 30_000;

export type StepTimerDeps = {
  /** Writes a line to the runner log. */
  log: (message: string) => void;
  /** Posts a `runner.warning`. */
  warn: (message: string) => void;
  now?: () => number;
  slowMs?: number;
};

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

/**
 * Runs the steps of a session's start one by one and times each: every step's time goes to the runner
 * log, and one that passes `slowMs` is warned of once, by name, as soon as it has passed (a step that
 * blocks the event loop is told when it returns), so a launch that stalls says where instead of going
 * quiet until the deadline.
 */
export function stepTimer(deps: StepTimerDeps) {
  const { log, warn, now = Date.now, slowMs = SLOW_STEP_MS } = deps;
  return async function step<T>(
    name: string,
    run: () => T | Promise<T>,
  ): Promise<T> {
    const startedAt = now();
    let warned = false;
    const slow = () => {
      if (warned) return;
      warned = true;
      warn(
        `startup step "${name}" is slow: ${seconds(now() - startedAt)} so far`,
      );
    };
    const timer = setTimeout(slow, slowMs + 1);
    try {
      return await run();
    } finally {
      clearTimeout(timer);
      const took = now() - startedAt;
      log(`startup step ${name}: ${took} ms`);
      if (took > slowMs && !warned) {
        warned = true;
        warn(`startup step "${name}" took ${seconds(took)}`);
      }
    }
  };
}
