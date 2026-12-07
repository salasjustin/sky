import { expect, test } from "vitest";
import {
  type Credential,
  clampWeight,
  finding,
  saveSummary,
  subscriptionRows,
  useFirstWeight,
} from "./subscriptions.js";

const NOW = new Date(2026, 11, 6, 10, 44, 12).getTime();
const sub = (
  name: string,
  weight: number,
  over: Partial<Credential> = {},
): Credential => ({
  name,
  kind: "subscription",
  limitedUntil: null,
  outOfCredit: false,
  weight,
  usage: null,
  ...over,
});
const used = (five: number, seven: number): Credential["usage"] => ({
  fiveHour: { utilization: five, resetsAt: null },
  sevenDay: { utilization: seven, resetsAt: null },
});

const creds = [sub("default (hi@)", 5), sub("proton", 4), sub("work", 3)];
const none = new Map<string, number>();
const names = (rows: ReturnType<typeof subscriptionRows>) =>
  rows.map((r) => r.credential.name);

test("subscriptions come in the order Sky uses them: highest weight, then most headroom, then as listed", () => {
  const tied = [
    sub("a", 5, { usage: used(0.9, 0.1) }),
    sub("b", 5, { usage: used(0.2, 0.3) }),
    sub("c", 5),
    sub("d", 9),
  ];
  // d has the weight; b has more headroom than a; c was never read, which ranks last of the tie
  expect(names(subscriptionRows(tied, none, NOW))).toEqual([
    "d",
    "b",
    "a",
    "c",
  ]);
  expect(
    subscriptionRows(creds, none, NOW).map((r) => [r.position, r.weight]),
  ).toEqual([
    [1, 5],
    [2, 4],
    [3, 3],
  ]);
});

test("a window past its reset counts as new when ranking", () => {
  const stale = sub("old", 5, {
    usage: {
      fiveHour: {
        utilization: 1,
        resetsAt: new Date(NOW - 1000).toISOString(),
      },
      sevenDay: null,
    },
  });
  const busy = sub("busy", 5, { usage: used(0.5, 0.5) });
  expect(names(subscriptionRows([busy, stale], none, NOW))[0]).toBe("old");
});

test("API keys are not subscription rows", () => {
  const key: Credential = { ...sub("api", 0), kind: "api-key", weight: null };
  expect(subscriptionRows([...creds, key], none, NOW)).toHaveLength(3);
});

test("an edit relabels the order but leaves the rows where they were, and marks the row changed", () => {
  const rows = subscriptionRows(creds, new Map([["proton", 6]]), NOW);
  expect(names(rows)).toEqual(["default (hi@)", "proton", "work"]);
  const proton = rows[1];
  expect(proton).toMatchObject({
    weight: 6,
    saved: 4,
    position: 1,
    savedPosition: 2,
    changed: true,
  });
  expect(rows[0]).toMatchObject({
    position: 2,
    savedPosition: 1,
    changed: false,
  });
  expect(saveSummary(rows)).toBe(
    "Saving makes the proton subscription first, then default (hi@).",
  );
});

test("an edit that leaves the first where it was says what it changes", () => {
  const one = subscriptionRows(creds, new Map([["work", 2]]), NOW);
  expect(saveSummary(one)).toBe(
    "Saving changes the weight of work from 3 to 2.",
  );
  const two = subscriptionRows(
    creds,
    new Map([
      ["work", 2],
      ["proton", 3],
    ]),
    NOW,
  );
  expect(saveSummary(two)).toBe("Saving changes 2 weights.");
});

test("use first is the highest weight shown plus one", () => {
  const rows = subscriptionRows(creds, none, NOW);
  expect(useFirstWeight(rows, "proton")).toBe(6);
  expect(useFirstWeight(rows, "work")).toBe(6);
  // the edits already made count: the highest is what the page shows now
  const edited = subscriptionRows(creds, new Map([["proton", 9]]), NOW);
  expect(useFirstWeight(edited, "work")).toBe(10);
});

test("use first stops at 100", () => {
  const top = subscriptionRows([sub("a", 100), sub("b", 4)], none, NOW);
  expect(useFirstWeight(top, "b")).toBe(100);
  const near = subscriptionRows([sub("a", 99), sub("b", 4)], none, NOW);
  expect(useFirstWeight(near, "b")).toBe(100);
});

test("weights are held between 1 and 100", () => {
  expect(clampWeight(0)).toBe(1);
  expect(clampWeight(101)).toBe(100);
  expect(clampWeight(7.4)).toBe(7);
});

test("the finding says who is used first and who is limited until when", () => {
  const limited = sub("work", 3, {
    limitedUntil: new Date(2026, 11, 7, 2, 10).toISOString(),
  });
  const rows = subscriptionRows([...creds.slice(0, 2), limited], none, NOW);
  expect(finding(rows, NOW)).toBe(
    "The default (hi@) subscription is used first. The work subscription is limited until Mon 7 Dec 02:10.",
  );
  // a limited subscription is not the one used first, even at the top
  const top = subscriptionRows(
    [sub("a", 9, { limitedUntil: limited.limitedUntil }), sub("b", 1)],
    none,
    NOW,
  );
  expect(finding(top, NOW)).toMatch(/^The b subscription is used first\./);
});
