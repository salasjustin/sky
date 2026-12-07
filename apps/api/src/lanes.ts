import { zValidator } from "@hono/zod-validator";
import { agents, type Db, runs } from "@sky/db";
import type { AgentId, EnvironmentId, RunId, RunStatus } from "@sky/shared";
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { errorCodes } from "./agent-list.js";
import { ownAgents, type Principal } from "./auth.js";
import { apiError } from "./errors.js";
import { factory } from "./factory.js";

export type LaneRun = {
  runId: RunId;
  agentId: AgentId;
  startedAt: string;
  endedAt: string | null;
  outcome: RunStatus;
  errorCode: string | null;
  waitingSince: string | null;
};

export type Lanes = {
  since: string;
  data: { environmentId: EnvironmentId; runs: LaneRun[] }[];
};

const LANE_CAP = 50;

const endedStatuses = ["finished", "failed", "stopped"] as const;

// an ended run ends at its terminal event, else its last event, else its creation, as `GET /v1/agents` reports it
const endedAt = sql<
  string | null
>`case when ${inArray(runs.status, [...endedStatuses])} then coalesce(
  (select max(e.ts) from events e where e.run_id = ${runs.id} and e.type in ('run.finished', 'run.failed', 'run.stopped')),
  (select e.ts from events e where e.run_id = ${runs.id} order by e.id desc limit 1),
  ${runs.createdAt}
) end`;

// a waiting run always has one open request: deciding or withdrawing it moves the run to `running`
const waitingSince = sql<
  string | null
>`case when ${runs.status} = 'waiting' then
  (select q.created_at from run_requests q where q.run_id = ${runs.id} and q.decided_at is null)
end`;

/**
 * Every environment's runs that overlap the `hours` before now, its 50 most recent oldest first, for
 * the runs `principal` may see. One statement reads the runs and one the failed ones' error codes.
 */
export function listLanes(db: Db, principal: Principal, hours: number): Lanes {
  const since = new Date(Date.now() - hours * 3_600_000).toISOString();
  const overlapping = db
    .select({
      runId: runs.id,
      agentId: runs.agentId,
      envId: agents.envId,
      startedAt: runs.createdAt,
      status: runs.status,
      endedAt: endedAt.as("ended_at"),
      waitingSince: waitingSince.as("waiting_since"),
      seq: sql<number>`${runs}.rowid`.as("seq"),
      // 1 for the environment's newest run, ties by insert order
      recency:
        sql<number>`row_number() over (partition by ${agents.envId} order by ${runs.createdAt} desc, ${runs}.rowid desc)`.as(
          "recency",
        ),
    })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(
      and(
        ownAgents(principal),
        // as `canUseEnv` decides, in SQL so the cap counts only runs the caller sees
        principal.role === "admin"
          ? undefined
          : inArray(agents.envId, principal.environmentIds),
        or(
          gte(runs.createdAt, since),
          notInArray(runs.status, [...endedStatuses]),
          gte(endedAt, since),
        ),
      ),
    )
    .as("overlapping");
  const rows = db
    .select()
    .from(overlapping)
    .where(lte(overlapping.recency, LANE_CAP))
    .orderBy(
      asc(overlapping.envId),
      asc(overlapping.startedAt),
      asc(overlapping.seq),
    )
    .all();
  const codes = errorCodes(
    db,
    rows.flatMap((r) => (r.status === "failed" ? [r.runId] : [])),
  );
  const lanes = new Map<EnvironmentId, LaneRun[]>();
  for (const r of rows) {
    const lane = lanes.get(r.envId) ?? [];
    lanes.set(r.envId, lane);
    lane.push({
      runId: r.runId,
      agentId: r.agentId,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      outcome: r.status,
      errorCode: codes.get(r.runId) ?? null,
      waitingSince: r.waitingSince,
    });
  }
  return {
    since,
    data: [...lanes].map(([environmentId, runs]) => ({ environmentId, runs })),
  };
}

export const LanesQuery = z.object({
  hours: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(24))
    .default(4),
});

const lanesQuery = zValidator("query", LanesQuery, (result, c) => {
  if (!result.success) {
    return apiError(c, 400, "invalid_query", z.prettifyError(result.error));
  }
});

export const laneRoutes = () =>
  factory.createApp().get("/", lanesQuery, (c) => {
    const { hours } = c.req.valid("query");
    return c.json(listLanes(c.var.db, c.var.principal, hours), 200);
  });
