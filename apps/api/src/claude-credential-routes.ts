import { type Db, environments, runs } from "@sky/db";
import {
  type ClaudeCredentialList,
  type ClaudeCredentialSummary,
  type ClaudeCreditCleared,
  ClaudeOrderInput,
  type ClaudeOrderSet,
  ClaudePoolInput,
  type ClaudePoolSet,
  ClaudeRenewalInput,
  type ClaudeRenewalSet,
  ClaudeWeightInput,
  type ClaudeWeightSet,
  GATEWAY_CREDENTIAL,
  GOOGLE_CREDENTIAL,
  isEnvironmentHeldCredential,
  isGeminiCredential,
  isKeyCredential,
  POOL_CREDENTIAL,
} from "@sky/shared";
import { asc, gte, sql } from "drizzle-orm";
import type { Context } from "hono";
import { adminOnly } from "./auth.js";
import {
  type ApiKeyCredit,
  apiKeyCredentials,
  byRank,
  clearRenewalDay,
  clearWeight,
  completeOrder,
  credentialNameOf,
  DEFAULT_WEIGHT,
  gatewayCredentials,
  gatewayHolders,
  geminiCredentials,
  geminiHolders,
  heldCredentials,
  limitedUntil,
  orderProblem,
  rankOf,
  renewalDays,
  setOrder,
  setRenewalDay,
  setWeight,
  storedWeights,
  subscriptionNames,
} from "./claude-credentials.js";
import type { AccountEmails } from "./claude-email.js";
import { exhaustsFirst, poolMembers, setExhaustFirst } from "./claude-pool.js";
import { storedUsage } from "./claude-usage.js";
import type { Config } from "./config.js";
import { apiError } from "./errors.js";
import { type AppEnv, factory } from "./factory.js";
import type { Launcher } from "./launch.js";
import { liveEvents } from "./live-events.js";
import { body, jsonBody } from "./validation.js";

/** The refusal for a weight or a renewal day on a name that isn't a credential this server holds. */
const noCredential = (c: Context<AppEnv>, name: string) =>
  apiError(
    c,
    404,
    "not_found",
    `this server holds no credential named ${JSON.stringify(name)}; it has: ${heldCredentials(c.var.config, c.var.db).join(", ") || "none"}`,
  );

/**
 * Refuses a `PUT /order` that names a credential this server doesn't hold, or one twice, as
 * `invalid_order` naming which; a list may leave credentials out. A body that isn't a list of names
 * is left to the validator after it.
 */
const validOrder = factory.createMiddleware(async (c, next) => {
  const { order } = ((await c.req.json()) ?? {}) as { order?: unknown };
  const problem =
    Array.isArray(order) && order.every((name) => typeof name === "string")
      ? orderProblem(c.var.config, order, [
          ...geminiCredentials(c.var.db),
          ...gatewayCredentials(c.var.db),
        ])
      : undefined;
  if (problem) return apiError(c, 400, "invalid_order", problem);
  await next();
});

/** What `GET /v1/claude-credentials` answers, which a `claude_credentials.changed` frame carries too. */
export function credentialList(
  db: Db,
  config: Config,
  credit: ApiKeyCredit,
  emails: AccountEmails,
): ClaudeCredentialList {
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
      runtime: environments.runtime,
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
  const holders = geminiHolders(db);
  const gateways = gatewayHolders(db);
  const listed = [
    ...subscriptionNames(config).map((name) => ({
      name,
      kind: "subscription" as const,
    })),
    ...apiKeyCredentials(config).map((name) => ({
      name,
      kind: "api-key" as const,
    })),
    ...[...geminiHolders(db).keys()].map((name) => ({
      name,
      kind:
        name === GOOGLE_CREDENTIAL
          ? ("subscription" as const)
          : ("api-key" as const),
    })),
    ...(gateways.length === 0
      ? []
      : [{ name: GATEWAY_CREDENTIAL, kind: "api-key" as const }]),
  ];
  const renewals = renewalDays(db);
  const weightByName = new Map(
    [...weights].map(([name, { weight }]) => [name, weight]),
  );
  const ranked = listed
    .map(({ name }) => rankOf(name, weightByName))
    .sort(byRank)
    .map(({ name }) => name);
  const summary = (
    name: string,
    kind: ClaudeCredentialSummary["kind"],
  ): ClaudeCredentialSummary => ({
    name,
    kind,
    provider:
      name === GATEWAY_CREDENTIAL
        ? "gateway"
        : isGeminiCredential(name)
          ? "gemini"
          : "claude",
    renewalDay:
      name === GATEWAY_CREDENTIAL ? null : (renewals.get(name) ?? null),
    email: emails.emailOf(name),
    // the environments on each row: assignments for server-held rows, an unset one counting as
    // `default`; eligible secret holders for environment-held rows
    environments:
      name === GATEWAY_CREDENTIAL
        ? gateways
            .filter((env) => env.runtime === "codex" || env.runtime === "fx")
            .map(({ id, name }) => ({ id, name }))
        : isGeminiCredential(name)
          ? (holders.get(name) ?? [])
              .filter((h) => {
                const env = assigned.find((e) => e.id === h.id);
                return (
                  env !== undefined &&
                  (env.credential === name ||
                    (!isGeminiCredential(env.credential ?? "") &&
                      env.runtime === "agy"))
                );
              })
              .map(({ id, name }) => ({ id, name }))
          : assigned
              .filter((e) => credentialNameOf(e.credential) === name)
              .map(({ id, name }) => ({ id, name })),
    outOfCredit:
      kind === "api-key" &&
      name !== GATEWAY_CREDENTIAL &&
      credit.outOfCredit(name),
    limitedUntil:
      kind === "subscription" && !isEnvironmentHeldCredential(name)
        ? (limitedUntil(db, name, now)?.toISOString() ?? null)
        : null,
    runsToday: todays.get(name) ?? 0,
    usage:
      kind === "subscription" && !isEnvironmentHeldCredential(name)
        ? (storedUsage(db, name) ?? null)
        : null,
    weight:
      weights.get(name)?.weight ??
      (kind === "subscription" ? DEFAULT_WEIGHT : null),
    position: ranked.indexOf(name) + 1,
    weightChangedAt: weights.get(name)?.updatedAt ?? null,
    poolEnvironments:
      kind === "subscription" && !isEnvironmentHeldCredential(name)
        ? assigned
            .filter(
              (e) =>
                e.credential === POOL_CREDENTIAL &&
                poolMembers(config, e.pool).includes(name),
            )
            .map(({ id, name }) => ({ id, name }))
        : [],
  });
  const data = listed.map(({ name, kind }) => summary(name, kind));
  return { data, exhaustFirst: exhaustsFirst(db) };
}

/**
 * `GET /v1/claude-credentials`: every credential this server holds, who uses it, whether it is
 * limited or out of credit, its weight and its position in the order, and the pool's `exhaustFirst`;
 * `PUT /v1/claude-credentials/order` puts the credentials it names on top in that order, API keys
 * included, the ones it leaves out keeping their relative places after them, and
 * `PUT /v1/claude-credentials/pool` sets `exhaustFirst`; `POST /v1/claude-credentials/:name/clear-credit`
 * clears an API key's out-of-credit mark once it is topped up; `PUT` and `DELETE`
 * `/v1/claude-credentials/:name/weight` set a subscription's weight (1 to 100) and take it back to 1.
 * Admin only.
 */
export function claudeCredentialRoutes(
  launcher: Launcher,
  emails: AccountEmails,
) {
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
    .put(
      "/order",
      adminOnly,
      jsonBody,
      validOrder,
      body(ClaudeOrderInput),
      (c) => {
        // a list that leaves rows out ranks the ones it names first; the rest keep their relative order after them
        const weights = new Map(
          [...storedWeights(c.var.db)].map(([name, { weight }]) => [
            name,
            weight,
          ]),
        );
        const current = heldCredentials(c.var.config, c.var.db)
          .map((name) => rankOf(name, weights))
          .sort(byRank)
          .map(({ name }) => name);
        const named = c.req.valid("json").order;
        const order = completeOrder(named, current);
        // every subscription gets a weight from its place in the whole order, so one left out weighs less than the
        // named ones (exhaust-first off still multiplies by room); only a key with no weight stored stays unstored
        setOrder(
          c.var.db,
          order,
          new Set([
            ...named,
            ...order.filter(
              (name) => !isKeyCredential(name) || weights.has(name),
            ),
          ]),
        );
        liveEvents.credentialsChanged("order");
        return c.json({ order } satisfies ClaudeOrderSet, 200);
      },
    )
    .put("/pool", adminOnly, jsonBody, body(ClaudePoolInput), (c) => {
      const { exhaustFirst } = c.req.valid("json");
      setExhaustFirst(c.var.db, exhaustFirst);
      liveEvents.credentialsChanged("pool");
      return c.json({ exhaustFirst } satisfies ClaudePoolSet, 200);
    })
    .put("/:name/weight", adminOnly, jsonBody, body(ClaudeWeightInput), (c) => {
      const name = c.req.param("name");
      if (!heldCredentials(c.var.config, c.var.db).includes(name)) {
        return noCredential(c, name);
      }
      const { weight } = c.req.valid("json");
      setWeight(c.var.db, name, weight);
      // a weight moves the credential in the order
      liveEvents.credentialsChanged("order");
      return c.json(
        { name, weight, wasSet: true } satisfies ClaudeWeightSet,
        200,
      );
    })
    .delete("/:name/weight", adminOnly, (c) => {
      const name = c.req.param("name");
      // a weight stored for a credential the server no longer holds can still be cleared
      const wasSet = clearWeight(c.var.db, name);
      if (!wasSet && !heldCredentials(c.var.config, c.var.db).includes(name)) {
        return noCredential(c, name);
      }
      if (wasSet) liveEvents.credentialsChanged("order");
      return c.json(
        { name, weight: DEFAULT_WEIGHT, wasSet } satisfies ClaudeWeightSet,
        200,
      );
    })
    .put(
      "/:name/renewal",
      adminOnly,
      jsonBody,
      body(ClaudeRenewalInput),
      (c) => {
        const name = c.req.param("name");
        if (name === GATEWAY_CREDENTIAL) {
          return apiError(
            c,
            400,
            "invalid_renewal",
            "a gateway key has no renewal day to set",
          );
        }
        if (!heldCredentials(c.var.config, c.var.db).includes(name)) {
          return noCredential(c, name);
        }
        const { day } = c.req.valid("json");
        setRenewalDay(c.var.db, name, day);
        liveEvents.credentialsChanged("order");
        return c.json(
          { name, renewalDay: day } satisfies ClaudeRenewalSet,
          200,
        );
      },
    )
    .delete("/:name/renewal", adminOnly, (c) => {
      const name = c.req.param("name");
      if (name === GATEWAY_CREDENTIAL) {
        return apiError(
          c,
          400,
          "invalid_renewal",
          "a gateway key has no renewal day to set",
        );
      }
      const wasSet = clearRenewalDay(c.var.db, name);
      if (!wasSet && !heldCredentials(c.var.config, c.var.db).includes(name)) {
        return noCredential(c, name);
      }
      if (wasSet) liveEvents.credentialsChanged("order");
      return c.json({ name, renewalDay: null } satisfies ClaudeRenewalSet, 200);
    })
    .get("/", adminOnly, (c) =>
      c.json(credentialList(c.var.db, c.var.config, launcher, emails), 200),
    );
}
