import { environments, runs } from "@sky/db";
import {
  type ClaudeCredentialSummary,
  type ClaudeCreditCleared,
  ClaudeWeightInput,
  type ClaudeWeightSet,
  POOL_CREDENTIAL,
} from "@sky/shared";
import { asc, gte, sql } from "drizzle-orm";
import type { Context } from "hono";
import { adminOnly } from "./auth.js";
import {
  apiKeyCredentials,
  clearWeight,
  credentialNameOf,
  DEFAULT_WEIGHT,
  limitedUntil,
  setWeight,
  storedWeights,
  subscriptionNames,
} from "./claude-credentials.js";
import { poolMembers } from "./claude-pool.js";
import { storedUsage } from "./claude-usage.js";
import { apiError } from "./errors.js";
import { type AppEnv, factory } from "./factory.js";
import type { Launcher } from "./launch.js";
import { body, jsonBody } from "./validation.js";

/** The refusal for a weight on a name that isn't a subscription this server holds (an API key's included). */
const noSubscription = (c: Context<AppEnv>, name: string) =>
  apiError(
    c,
    404,
    "not_found",
    `this server holds no subscription token named ${JSON.stringify(name)}; weights are for subscriptions, and it has: ${subscriptionNames(c.var.config).join(", ") || "none"}`,
  );

/**
 * `GET /v1/claude-credentials`: every credential this server holds, who uses it, whether it is
 * limited or out of credit, and a subscription's weight; `POST /v1/claude-credentials/:name/clear-credit`
 * clears an API key's out-of-credit mark once it is topped up; `PUT` and `DELETE`
 * `/v1/claude-credentials/:name/weight` set a subscription's weight (1 to 100) and take it back to 1.
 * Admin only.
 */
export function claudeCredentialRoutes(launcher: Launcher) {
  return factory
    .createApp()
    .post("/:name/clear-credit", adminOnly, (c) => {
      const cleared = launcher.clearCredit(c.req.param("name"));
      if (!cleared) {
        return apiError(
          c,
          404,
          "not_found",
          `this server holds no Anthropic API key named ${JSON.stringify(c.req.param("name"))}; it has: ${apiKeyCredentials(c.var.config).join(", ") || "none"}`,
        );
      }
      return c.json(
        {
          name: cleared.credential,
          outOfCredit: false,
          wasOutOfCredit: cleared.wasOut,
        } satisfies ClaudeCreditCleared,
        200,
      );
    })
    .put("/:name/weight", adminOnly, jsonBody, body(ClaudeWeightInput), (c) => {
      const name = c.req.param("name");
      if (!subscriptionNames(c.var.config).includes(name)) {
        return noSubscription(c, name);
      }
      const { weight } = c.req.valid("json");
      setWeight(c.var.db, name, weight);
      return c.json(
        { name, weight, wasSet: true } satisfies ClaudeWeightSet,
        200,
      );
    })
    .delete("/:name/weight", adminOnly, (c) => {
      const name = c.req.param("name");
      // a weight stored for a subscription the server no longer holds can still be cleared
      const wasSet = clearWeight(c.var.db, name);
      if (!wasSet && !subscriptionNames(c.var.config).includes(name)) {
        return noSubscription(c, name);
      }
      return c.json(
        { name, weight: DEFAULT_WEIGHT, wasSet } satisfies ClaudeWeightSet,
        200,
      );
    })
    .get("/", adminOnly, (c) => {
      const { db, config } = c.var;
      const now = new Date();
      const midnight = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      ).toISOString();
      const assigned = db
        .select({
          id: environments.id,
          name: environments.name,
          credential: environments.claudeCredential,
          pool: environments.claudePool,
        })
        .from(environments)
        .orderBy(asc(environments.createdAt), asc(sql`rowid`))
        .all();
      const todays = new Map(
        db
          .select({
            credential: runs.claudeCredential,
            n: sql<number>`count(*)`,
          })
          .from(runs)
          .where(gte(runs.createdAt, midnight))
          .groupBy(runs.claudeCredential)
          .all()
          .map((r) => [r.credential, Number(r.n)]),
      );
      const weights = storedWeights(db);
      const summary = (
        name: string,
        kind: ClaudeCredentialSummary["kind"],
      ): ClaudeCredentialSummary => ({
        name,
        kind,
        environments: assigned
          .filter((e) => credentialNameOf(e.credential) === name)
          .map(({ id, name }) => ({ id, name })),
        outOfCredit: kind === "api-key" && launcher.outOfCredit(name),
        limitedUntil:
          kind === "subscription"
            ? (limitedUntil(db, name, now)?.toISOString() ?? null)
            : null,
        runsToday: todays.get(name) ?? 0,
        usage: kind === "subscription" ? (storedUsage(db, name) ?? null) : null,
        weight:
          kind === "subscription"
            ? (weights.get(name)?.weight ?? DEFAULT_WEIGHT)
            : null,
        weightChangedAt:
          kind === "subscription"
            ? (weights.get(name)?.updatedAt ?? null)
            : null,
        poolEnvironments:
          kind === "subscription"
            ? assigned
                .filter(
                  (e) =>
                    e.credential === POOL_CREDENTIAL &&
                    poolMembers(config, e.pool).includes(name),
                )
                .map(({ id, name }) => ({ id, name }))
            : [],
      });
      const data = [
        ...subscriptionNames(config).map((name) =>
          summary(name, "subscription"),
        ),
        ...apiKeyCredentials(config).map((name) => summary(name, "api-key")),
      ];
      return c.json({ data }, 200);
    });
}
