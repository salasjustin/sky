import { z } from "zod";
import { AgentState, GithubUrl } from "./agent.js";
import { AgentId } from "./ids.js";

/** A pull request's state as GitHub last showed it; a merged one is `merged`, never `closed`. */
export const PullRequestState = z.enum(["open", "draft", "merged", "closed"]);
export type PullRequestState = z.infer<typeof PullRequestState>;

/**
 * One agent an environment is building (its latest run is active, or its pull request is open, draft
 * or never looked up), or one whose pull request landed in the last 24 hours (`landed`, never counted).
 */
export const BuildingItem = z.object({
  agentId: AgentId,
  /** The GitHub branch: the one the agent started from, else its own. */
  branch: z.string().min(1),
  branchUrl: GithubUrl,
  run: z.object({
    state: AgentState,
    /** When the latest run last changed state: its last event, else its creation. */
    changedAt: z.iso.datetime(),
  }),
  /** Null for an agent with no pull request on record. */
  pr: z
    .object({
      number: z.int().positive(),
      url: GithubUrl,
      /** Null until a lookup has seen the pull request. */
      title: z.string().nullable(),
      state: PullRequestState.nullable(),
      mergedAt: z.iso.datetime().nullable(),
      closedAt: z.iso.datetime().nullable(),
    })
    .nullable(),
  landed: z.boolean(),
});
export type BuildingItem = z.infer<typeof BuildingItem>;

/**
 * How the pull requests were looked up: `ok` (or nothing tried yet), `failed` (the items are the last
 * known), `no-connector` (the environment has no `GITHUB_CONNECTOR`, so none can be).
 */
export const BuildingLookup = z.enum(["ok", "failed", "no-connector"]);
export type BuildingLookup = z.infer<typeof BuildingLookup>;

/** `GET /v1/environments/:id/building`: waiting first, then running, open pull requests, landed. */
export const EnvironmentBuilding = z.object({
  items: z.array(BuildingItem),
  /** The newest lookup among the items' pull requests; null when none has been looked up. */
  lookedUpAt: z.iso.datetime().nullable(),
  lookup: BuildingLookup,
});
export type EnvironmentBuilding = z.infer<typeof EnvironmentBuilding>;
