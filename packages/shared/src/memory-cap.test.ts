import { expect, test } from "vitest";
import { memoryBudget, memoryCap, parseOomKills } from "./memory-cap.js";

const reserveMb = 768;

test("a guest that reports more than the limit is capped at the limit: sky less the reserve, its parent less 256 MB", () => {
  expect(memoryCap({ memTotalMb: 16_000, limitMb: 8192, reserveMb })).toEqual({
    maxMb: 7424,
    parentMb: 7936,
  });
});

test("a guest that reports less than the limit is capped below its own total", () => {
  expect(memoryCap({ memTotalMb: 4096, limitMb: 8192, reserveMb })).toEqual({
    maxMb: 3328,
    parentMb: 3840,
  });
});

test("the cap has no memory.high, which with no swap would stall processes instead of killing one", () => {
  expect(
    Object.keys(
      memoryCap({ memTotalMb: 16_000, limitMb: 8192, reserveMb }) ?? {},
    ),
  ).toEqual(["maxMb", "parentMb"]);
});

test("sky is never capped above its parent, whatever the reserve", () => {
  expect(
    memoryCap({ memTotalMb: 16_000, limitMb: 8192, reserveMb: 0 }),
  ).toEqual({ maxMb: 7936, parentMb: 7936 });
});

test("a limit of 0 turns the cap off, whatever the guest reports", () => {
  expect(
    memoryCap({ memTotalMb: 16_000, limitMb: 0, reserveMb }),
  ).toBeUndefined();
});

test("a limit at or below the reserve still leaves a cap the work can start in", () => {
  expect(memoryCap({ memTotalMb: 16_000, limitMb: 512, reserveMb })).toEqual({
    maxMb: 256,
    parentMb: 256,
  });
});

test("memory.events' oom_kill is read, and absent when the file has none", () => {
  expect(
    parseOomKills(
      "low 0\nhigh 4\nmax 2\noom 1\noom_kill 3\noom_group_kill 0\n",
    ),
  ).toBe(3);
  expect(parseOomKills("low 0\nhigh 0\n")).toBeUndefined();
});

test("the budget names the cap, who shares it, and the rule that follows", () => {
  const text = memoryBudget(7424);
  expect(text).toContain("7424 MB");
  expect(text).toContain("parent session");
  expect(text).toContain("every other run on this environment");
  expect(text).not.toContain("preview");
  expect(text).toContain(
    "dispatch at most 2 subagents at a time, and never run two builds, type checks or test suites at once",
  );
});
