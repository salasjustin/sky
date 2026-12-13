import { agents, type Db, runs, secrets } from "@sky/db";
import type {
  AgentId,
  AgentPullRequest,
  BuildingItem,
  EnvironmentId,
} from "@sky/shared";
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import {
  lastEventAt,
  latestRunRowid,
  pullRequestOf,
  stateOf,
} from "./agent-list.js";
import { buildingGroup, buildingKind } from "./building-rule.js";
import type { Tx } from "./runs.js";

/** A branch name as a GitHub URL path: escaped per segment, since a name may hold `#` or `%`. */
export const branchPath = (branch: string) =>
  branch.split("/").map(encodeURIComponent).join("/");

const NO_LOOKUP = {
  prTitle: null,
  prState: null,
  prClosedAt: null,
  prLookedUpAt: null,
} as const;

/**
 * The agent columns that record `pr`: a number other than the stored one replaces it and clears what
 * a lookup last saw of the old one; the same number keeps that and takes the url.
 */
export function pullRequestChange(
  tx: Db | Tx,
  agentId: AgentId,
  pr: AgentPullRequest,
) {
  const stored = tx
    .select({ prNumber: agents.prNumber })
    .from(agents)
    .where(eq(agents.id, agentId))
    .get();
  return stored?.prNumber === pr.number
    ? { prUrl: pr.url }
    : { prNumber: pr.number, prUrl: pr.url, ...NO_LOOKUP };
}

// the GitHub branch the agent's latest recorded publish went to
const publishedBranch = sql<
  string | null
>`(select json_extract(r.rollup, '$.published.branch') from runs r where r.agent_id = ${agents.id} and json_extract(r.rollup, '$.published.branch') is not null order by r.created_at desc, r.rowid desc limit 1)`;

/**
 * Every unarchived agent of `envIds` that `visible` admits (`ownAgents` of the reader; all when undefined)
 * with its latest run's state and its stored pull request, in one read.
 */
export function agentFactsIn(
  db: Db | Tx,
  envIds: EnvironmentId[],
  visible?: SQL,
) {
  if (envIds.length === 0) return [];
  return db
    .select({
      id: agents.id,
      envId: agents.envId,
      branch: agents.branch,
      remoteBranch: agents.remoteBranch,
      createdAt: agents.createdAt,
      prNumber: agents.prNumber,
      prUrl: agents.prUrl,
      prTitle: agents.prTitle,
      prState: agents.prState,
      prClosedAt: agents.prClosedAt,
      prLookedUpAt: agents.prLookedUpAt,
      runState: stateOf,
      changedAt: lastEventAt,
      publishedBranch,
    })
    .from(agents)
    .leftJoin(runs, sql`${runs}.rowid = ${latestRunRowid}`)
    .where(
      and(inArray(agents.envId, envIds), isNull(agents.archivedAt), visible),
    )
    .all();
}
export type AgentFacts = ReturnType<typeof agentFactsIn>[number];

const kindOf = (agent: AgentFacts, now: number) =>
  buildingKind(
    {
      runState: agent.runState,
      pr:
        agent.prNumber === null
          ? null
          : { state: agent.prState, closedAt: agent.prClosedAt },
    },
    now,
  );

export type BuildingSummary = { buildingCount: number; hasGithub: boolean };

/**
 * Each of `envIds`' count of building agents `visible` admits, and whether it has a GitHub connector,
 * in two reads whatever their number.
 */
export function buildingSummaries(
  db: Db | Tx,
  envIds: EnvironmentId[],
  visible?: SQL,
  now = Date.now(),
): Map<EnvironmentId, BuildingSummary> {
  const summaries = new Map<EnvironmentId, BuildingSummary>(
    envIds.map((id) => [id, { buildingCount: 0, hasGithub: false }]),
  );
  if (envIds.length === 0) return summaries;
  for (const agent of agentFactsIn(db, envIds, visible)) {
    const summary = summaries.get(agent.envId);
    if (summary && kindOf(agent, now) === "building") summary.buildingCount++;
  }
  const connected = db
    .select({ envId: secrets.envId })
    .from(secrets)
    .where(
      and(
        inArray(secrets.envId, envIds),
        eq(secrets.name, "GITHUB_CONNECTOR"),
        eq(secrets.kind, "connector"),
      ),
    )
    .all();
  for (const { envId } of connected) {
    const summary = summaries.get(envId);
    if (summary) summary.hasGithub = true;
  }
  return summaries;
}

export const buildingSummaryOf = (
  db: Db | Tx,
  envId: EnvironmentId,
  visible?: SQL,
): BuildingSummary =>
  buildingSummaries(db, [envId], visible).get(envId) ?? {
    buildingCount: 0,
    hasGithub: false,
  };

/** The environment's building and landed agents in listing order, and the newest lookup among their pull requests. */
export function buildingItems(
  facts: AgentFacts[],
  repo: string,
  now = Date.now(),
): { items: BuildingItem[]; lookedUpAt: string | null } {
  const items: (BuildingItem & { group: number })[] = [];
  let lookedUpAt: string | null = null;
  for (const agent of facts) {
    const kind = kindOf(agent, now);
    if (!kind || agent.runState === null || agent.changedAt === null) continue;
    const landed = kind === "landed";
    const branch = agent.remoteBranch ?? agent.branch;
    const pr = pullRequestOf(agent);
    if (
      pr &&
      agent.prLookedUpAt !== null &&
      agent.prLookedUpAt > (lookedUpAt ?? "")
    ) {
      lookedUpAt = agent.prLookedUpAt;
    }
    items.push({
      group: buildingGroup(agent.runState, landed),
      agentId: agent.id,
      branch,
      branchUrl: `https://github.com/${repo}/tree/${branchPath(branch)}`,
      run: { state: agent.runState, changedAt: agent.changedAt },
      pr: pr && {
        ...pr,
        title: agent.prTitle,
        state: agent.prState,
        mergedAt: agent.prState === "merged" ? agent.prClosedAt : null,
        closedAt:
          agent.prState === "merged" || agent.prState === "closed"
            ? agent.prClosedAt
            : null,
      },
      landed,
    });
  }
  items.sort(
    (a, b) =>
      a.group - b.group || b.run.changedAt.localeCompare(a.run.changedAt),
  );
  return { items: items.map(({ group: _, ...item }) => item), lookedUpAt };
}
