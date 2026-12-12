import { expect, test } from "vitest";
import { ago, renewal, resetsIn, timeLeft } from "./time.js";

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

test.each([
  [4 * DAY + HOUR + 59 * MIN, "Resets in 4d 1h"],
  [DAY, "Resets in 1d 0h"],
  [HOUR + 8 * MIN + 30_000, "Resets in 1h 8m"],
  [42 * MIN, "Resets in 42m"],
  [MIN, "Resets in 1m"],
  [MIN - 1, "Resets in under 1m"],
  [0, "Resets in under 1m"],
  [-5 * MIN, "Resets in under 1m"],
])("%i ms until a reset reads %s", (ms, words) => {
  expect(resetsIn(ms)).toBe(words);
});

// Saturday 12 December 2026, mid-morning, in the browser's own zone
const at = (month: number, day: number, hour = 10) =>
  new Date(2026, month - 1, day, hour, 30).getTime();

test("a renewal reads in days, tomorrow or today, and names the exact date for a hover", () => {
  expect(renewal(18, at(12, 12))).toEqual({
    text: "Renews in 6 days",
    exact: "Fri 18 Dec, renews on the 18th each month",
  });
  expect(renewal(13, at(12, 12)).text).toBe("Renews tomorrow");
  expect(renewal(12, at(12, 12)).text).toBe("Renews today");
  // the hour of the day moves nothing: a renewal is a calendar day
  expect(renewal(12, at(12, 12, 23)).text).toBe("Renews today");
  expect(renewal(13, at(12, 12, 23)).text).toBe("Renews tomorrow");
});

test("a renewal day already past this month renews next month, across a year end", () => {
  expect(renewal(11, at(12, 12))).toEqual({
    text: "Renews in 30 days",
    exact: "Mon 11 Jan, renews on the 11th each month",
  });
});

test("a day a short month lacks renews on that month's last day", () => {
  // there is no 31 February: 28 February 2026 stands in
  expect(renewal(31, at(2, 5)).exact).toBe(
    "Sat 28 Feb, renews on the 31st each month",
  );
  expect(renewal(31, at(2, 5)).text).toBe("Renews in 23 days");
});

test("ordinals read right for 1, 2, 3, 11, 12, 13, 21 and 22", () => {
  const ordinals = [1, 2, 3, 11, 12, 13, 21, 22].map(
    (day) => /the (\d+\w+)/.exec(renewal(day, at(12, 1)).exact)?.[1],
  );
  expect(ordinals).toEqual([
    "1st",
    "2nd",
    "3rd",
    "11th",
    "12th",
    "13th",
    "21st",
    "22nd",
  ]);
});

test("ago reads just now under a minute, then the For column's span with ago", () => {
  expect(ago(59_000)).toBe("just now");
  expect(ago(6 * 60_000)).toBe("6 min ago");
  expect(ago(109 * 60_000)).toBe("1 h 49 min ago");
  expect(ago(120 * 60_000)).toBe("2 h ago");
});
