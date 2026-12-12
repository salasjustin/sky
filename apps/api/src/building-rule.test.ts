import type { PullRequestState } from "@sky/shared";
import { expect, test } from "vitest";
import {
  type BuildingFacts,
  buildingGroup,
  buildingKind,
} from "./building-rule.js";

const now = Date.parse("2026-12-12T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString();

const facts = (over: Partial<BuildingFacts> = {}): BuildingFacts => ({
  runState: "finished",
  pr: null,
  ...over,
});
const pr = (
  state: PullRequestState | null,
  closedAt: string | null = null,
) => ({
  state,
  closedAt,
});

test("an active run is building, with or without a pull request", () => {
  for (const runState of [
    "queued",
    "starting",
    "running",
    "waiting_answer",
    "waiting_approval",
  ] as const) {
    expect(buildingKind(facts({ runState }), now)).toBe("building");
    expect(
      buildingKind(facts({ runState, pr: pr("merged", hoursAgo(1)) }), now),
    ).toBe("building");
  }
});

test("an open or draft pull request is building whatever its run did", () => {
  for (const runState of ["finished", "failed", "stopped"] as const)
    for (const state of ["open", "draft"] as const)
      expect(buildingKind(facts({ runState, pr: pr(state) }), now)).toBe(
        "building",
      );
});

test("a pull request never looked up counts as open", () => {
  expect(buildingKind(facts({ pr: pr(null) }), now)).toBe("building");
});

test("a pull request merged or closed in the last 24 h is landed, and one older is not listed", () => {
  for (const state of ["merged", "closed"] as const) {
    expect(buildingKind(facts({ pr: pr(state, hoursAgo(23)) }), now)).toBe(
      "landed",
    );
    expect(
      buildingKind(facts({ pr: pr(state, hoursAgo(25)) }), now),
    ).toBeUndefined();
  }
});

test("a pull request landed exactly 24 h ago is still landed, and 1 ms more is not listed", () => {
  const exactly = new Date(now - 24 * 3_600_000).toISOString();
  const justOver = new Date(now - 24 * 3_600_000 - 1).toISOString();
  for (const state of ["merged", "closed"] as const) {
    expect(buildingKind(facts({ pr: pr(state, exactly) }), now)).toBe(
      "landed",
    );
    expect(
      buildingKind(facts({ pr: pr(state, justOver) }), now),
    ).toBeUndefined();
  }
});

test("a pull request merged long ago is not listed", () => {
  expect(
    buildingKind(facts({ pr: pr("merged", hoursAgo(24 * 30)) }), now),
  ).toBeUndefined();
});

test("a final pull request with no close time is not listed", () => {
  for (const state of ["merged", "closed"] as const) {
    expect(buildingKind(facts({ pr: pr(state, null) }), now)).toBeUndefined();
  }
});

test("an ended run with no pull request is not listed", () => {
  for (const runState of ["finished", "failed", "stopped", null] as const)
    expect(buildingKind(facts({ runState }), now)).toBeUndefined();
});

test("waiting comes first, then running and queued, then an ended run's open pull request, then landed", () => {
  const order = [
    buildingGroup("waiting_approval", false),
    buildingGroup("waiting_answer", false),
    buildingGroup("running", false),
    buildingGroup("queued", false),
    buildingGroup("finished", false),
    buildingGroup("finished", true),
  ];
  expect(order).toEqual([0, 0, 1, 1, 2, 3]);
});
