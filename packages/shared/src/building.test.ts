import { expect, test } from "vitest";
import { BuildingItem } from "./building.js";

const item = {
  agentId: "agt_7",
  branch: "feature/x",
  branchUrl: "https://github.com/acme/kru/tree/feature/x",
  run: { state: "finished", changedAt: "2026-12-12T10:00:00.000Z" },
  pr: {
    number: 12,
    url: "https://github.com/acme/kru/pull/12",
    title: null,
    state: null,
    mergedAt: null,
    closedAt: null,
  },
  landed: false,
};

test("a building item links to GitHub", () => {
  expect(BuildingItem.parse(item)).toEqual(item);
});

test("a building item's pull request and branch links are https://github.com ones, so no other href is ever served", () => {
  for (const url of [
    "javascript:alert(1)",
    "http://github.com/o/r/pull/42",
    "https://github.com.evil.io/o/r/pull/42",
    "https://evil.io/github.com/o/r/pull/42",
    "data:text/html,hi",
  ]) {
    expect(BuildingItem.safeParse({ ...item, branchUrl: url }).success).toBe(
      false,
    );
    expect(
      BuildingItem.safeParse({ ...item, pr: { ...item.pr, url } }).success,
    ).toBe(false);
  }
});
