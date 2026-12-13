import type { AgentState, PullRequestState } from "@sky/shared";

/** How long a merged or closed pull request stays listed, as landed. */
export const LANDED_FOR_MS = 24 * 3_600_000;

const activeStates: readonly AgentState[] = [
  "queued",
  "starting",
  "running",
  "waiting_answer",
  "waiting_approval",
];

export const isActiveState = (state: AgentState | null) =>
  state !== null && activeStates.includes(state);

/** A merged or closed pull request: final, so never looked up again. */
export const isFinalPr = (state: PullRequestState | null) =>
  state === "merged" || state === "closed";

/** What the rule reads of one unarchived agent: its latest run's state and its stored pull request. */
export type BuildingFacts = {
  runState: AgentState | null;
  /** `state` null is a pull request never looked up; `closedAt` is its merge or close time. */
  pr: { state: PullRequestState | null; closedAt: string | null } | null;
};

/**
 * Whether an agent is `building` (its latest run is active, or its pull request is open, draft or
 * never looked up), `landed` (its pull request merged or closed within 24 h and its run is not active;
 * listed, never counted), or neither (undefined).
 */
export function buildingKind(
  { runState, pr }: BuildingFacts,
  now: number,
): "building" | "landed" | undefined {
  if (isActiveState(runState)) return "building";
  if (!pr) return undefined;
  if (!isFinalPr(pr.state)) return "building";
  return pr.closedAt !== null && now - Date.parse(pr.closedAt) <= LANDED_FOR_MS
    ? "landed"
    : undefined;
}

/** Listing order: waiting on someone, then running, then an ended run's open pull request, then landed. */
export function buildingGroup(state: AgentState, landed: boolean): number {
  if (landed) return 3;
  if (state === "waiting_answer" || state === "waiting_approval") return 0;
  return isActiveState(state) ? 1 : 2;
}
