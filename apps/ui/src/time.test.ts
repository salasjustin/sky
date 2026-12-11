import { expect, test } from "vitest";
import { timeLeft } from "./time.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

test.each([
  [5 * DAY + 3 * HOUR + 59 * MIN, "5d 3h left"],
  [DAY, "1d 0h left"],
  [DAY - 1, "23h 59m left"],
  [HOUR + 12 * MIN + 30_000, "1h 12m left"],
  [HOUR, "1h 0m left"],
  [HOUR - 1, "59m left"],
  [42 * MIN, "42m left"],
  [MIN, "1m left"],
  [MIN - 1, "Under 1m left"],
  [0, "Under 1m left"],
  [-5 * MIN, "Under 1m left"],
])("%i ms reads %s", (ms, words) => {
  expect(timeLeft(ms)).toBe(words);
});
