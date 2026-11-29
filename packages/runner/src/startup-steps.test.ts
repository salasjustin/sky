import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SLOW_STEP_MS, stepTimer } from "./startup-steps.js";

describe("stepTimer", () => {
  const log = vi.fn();
  const warn = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    log.mockClear();
    warn.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  const slowStep = (ms: number) => () =>
    new Promise<string>((resolve) => setTimeout(() => resolve("done"), ms));

  test("a step under 30 s is logged and never warned of", async () => {
    const step = stepTimer({ log, warn });
    const done = step("proxy", slowStep(SLOW_STEP_MS - 1));
    await vi.advanceTimersByTimeAsync(SLOW_STEP_MS - 1);
    expect(await done).toBe("done");
    expect(log).toHaveBeenCalledWith(
      `startup step proxy: ${SLOW_STEP_MS - 1} ms`,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  test("a step that passes 30 s is warned of once, by name, while it is still running", async () => {
    const step = stepTimer({ log, warn });
    const done = step("seal copy", slowStep(95_000));
    await vi.advanceTimersByTimeAsync(SLOW_STEP_MS + 1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'startup step "seal copy" is slow: 30 s so far',
    );
    await vi.advanceTimersByTimeAsync(70_000);
    await done;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("startup step seal copy: 95000 ms");
  });

  test("a step that blocks the event loop past 30 s is warned of once it returns", async () => {
    let clock = 0;
    const step = stepTimer({ log, warn, now: () => clock });
    await step("sqlite", () => {
      clock += 41_000;
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('startup step "sqlite" took 41 s');
  });

  test("a step that throws is timed, and the error reaches the caller", async () => {
    const step = stepTimer({ log, warn });
    await expect(
      step("config", () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
    expect(log).toHaveBeenCalledWith("startup step config: 0 ms");
  });
});
