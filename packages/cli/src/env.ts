import { readFileSync } from "node:fs";
import {
  ClaudeCredentialName,
  ClaudeFallback,
  ClaudeSubscriptionName,
  CodexEnvironmentAuth,
  describeUnpublished,
  GATEWAY_CREDENTIAL,
  RebuildCheckSource,
  Runtime,
  UnpublishedAgent,
} from "@sky/shared";
import { z } from "zod";
import type { AgentCommand } from "./agent.js";
import { type ApiEnvironment, ApiError } from "./api.js";
import { envYaml } from "./env-yaml.js";
import { UsageError } from "./output.js";
import { resolveEnv, resolveEnvId } from "./secret.js";

/** Name last: it may hold spaces, so the fields before it split on whitespace. */
const envLine = (env: ApiEnvironment) =>
  `${env.id} ${env.status} ${env.repo} ${env.name}`;

function onlyEnv(sub: string, rest: string[]): string {
  const [ref, ...extra] = rest;
  if (ref === undefined || extra.length > 0) {
    throw new UsageError(
      `env ${sub} takes one argument, the env id or name`,
      true,
    );
  }
  return ref;
}

/** The ids from a 409 `webhooks_filter` delete refusal; undefined for any other error. */
function filteringWebhookIds(err: unknown): string[] | undefined {
  if (
    !(err instanceof ApiError) ||
    err.status !== 409 ||
    err.code !== "webhooks_filter"
  ) {
    return undefined;
  }
  const ids = err.details.webhookIds;
  return Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every((id) => typeof id === "string")
    ? ids
    : undefined;
}

const asObject = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** What a 409 `unpublished_work` refusal says, and what is at risk; undefined for any other error. */
function unpublishedWork(err: unknown):
  | {
      message: string;
      agents: UnpublishedAgent[];
      checked: RebuildCheckSource;
      unreachable?: string | undefined;
    }
  | undefined {
  if (
    !(err instanceof ApiError) ||
    err.status !== 409 ||
    err.code !== "unpublished_work"
  ) {
    return undefined;
  }
  const parsed = z
    .object({
      agents: z.array(UnpublishedAgent).min(1),
      checked: RebuildCheckSource,
      unreachable: z.string().optional(),
    })
    .safeParse(err.details);
  return parsed.success ? { message: err.message, ...parsed.data } : undefined;
}

/** Each agent at risk, one line each, and where the answer came from. */
function unpublishedLines(
  work: NonNullable<ReturnType<typeof unpublishedWork>>,
) {
  return [
    ...work.agents.map(describeUnpublished),
    ...(work.checked === "records"
      ? [
          `could not read the sprite (${work.unreachable ?? "no answer"}), so every agent that has run is listed: each may hold commits or uncommitted changes there that no one could see`,
        ]
      : []),
  ];
}

/**
 * `--pool`'s value: undefined when not given, null for `all` (every subscription the server holds),
 * else the names, in order.
 */
function parsePool(value: string | undefined): string[] | null | undefined {
  if (value === undefined) return undefined;
  const names = value
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "");
  if (names.length === 0) {
    throw new UsageError("--pool names no subscription", true);
  }
  // any case: `ALL` is what someone shouting at a terminal means
  if (names.some((n) => n.toLowerCase() === "all")) {
    if (names.length > 1) {
      throw new UsageError(
        "--pool=all takes no other subscription names",
        true,
      );
    }
    return null;
  }
  // checked here, not by the API's 400: a misspelt name is the invocation's fault (exit 2), not a failure
  const bad = names.find((n) => !ClaudeSubscriptionName.safeParse(n).success);
  if (bad !== undefined) {
    throw new UsageError(
      `${JSON.stringify(bad)} in --pool is not a subscription name: use one the server holds, in lowercase letters, digits and _`,
      true,
    );
  }
  return names;
}

/** The claude assignment `env show` and `env set-claude` print: names only. */
const claudeLine = (env: ApiEnvironment) =>
  `claude credential: ${env.claudeCredential ?? "default"}${env.claudePool ? ` [${env.claudePool.join(", ")}]` : ""} (fallback: ${env.claudeFallback})`;

/** `env show` names a v2 environment's generation and size; a v1 one prints nothing. */
const spritesLine = (env: ApiEnvironment) =>
  `sprites: v2 (Fly's beta), ${env.memoryGb} GB memory, ${env.cpus} CPUs`;

/** `env show` names a per-agent layout, and that it is not in effect until the forking lands; shared prints nothing. */
const isolationLine =
  "isolation: per-agent (not in effect yet: agents still share the environment's sprite)";

/** The runtime `env show` and `env set-runtime` print; null follows the env's `SKY_RUNTIME` secret. */
const runtimeLine = (env: ApiEnvironment) =>
  `runtime: ${env.runtime ?? "default (the SKY_RUNTIME secret, else claude-code)"}`;

/** `env show` says whether a refresh script is set, never the script; a final newline starts no line. */
const refreshLine = (env: ApiEnvironment) =>
  env.refresh === ""
    ? "refresh: none"
    : `refresh: set (${env.refresh.replace(/\n+$/, "").split("\n").length} lines, runs before every run)`;

/** The limit Sky caps the environment's work below and whose it is; nothing from an API that doesn't report it. */
const memoryLine = (env: ApiEnvironment) => {
  const { memory } = env;
  if (!memory) return undefined;
  const source =
    memory.source === "environment" ? "environment" : "server default";
  return memory.limitMb === 0
    ? `memory: no cap (${source})`
    : `memory: ${memory.limitMb} MB (${source})`;
};

/** `env show` names the webhook's format, url and how many events; the signing secret is never printed. */
const webhookLine = (webhook: NonNullable<ApiEnvironment["webhook"]>) =>
  `webhook: ${webhook.format} ${webhook.url} (${webhook.events.length} events)`;

export const env: AgentCommand = {
  options: {
    yes: { type: "boolean" },
    force: { type: "boolean" },
    fallback: { type: "string" },
    pool: { type: "string" },
    yaml: { type: "boolean" },
  },
  prepare(positionals, values) {
    const [sub, ...rest] = positionals;
    if (values.yes && sub !== "delete" && sub !== "rebuild") {
      throw new UsageError(
        "--yes only goes with env delete or env rebuild",
        true,
      );
    }
    if (values.force && sub !== "rebuild") {
      throw new UsageError("--force only goes with env rebuild", true);
    }
    if (values.yaml && sub !== "show") {
      throw new UsageError("--yaml only goes with env show", true);
    }
    if (values.fallback !== undefined && sub !== "set-claude") {
      throw new UsageError("--fallback only goes with env set-claude", true);
    }
    if (values.pool !== undefined && sub !== "set-claude") {
      throw new UsageError("--pool only goes with env set-claude", true);
    }
    if (sub === "list") {
      if (rest.length > 0) {
        throw new UsageError("env list takes no arguments", true);
      }
      return async (api, _io, out) => {
        const { raw, envs } = await api.listEnvironments();
        if (envs.length === 0 && !out.json) {
          out.progress("no environments; create one with sky apply <env.yaml>");
        } else {
          out.result(raw, envs.map(envLine).join("\n"));
        }
        return 0;
      };
    }
    if (sub === "show") {
      const ref = onlyEnv(sub, rest);
      return async (api, _io, out) => {
        const envId = await resolveEnvId(api, ref, out);
        if (envId === undefined) return 1;
        const { raw, env } = await api.getEnvironment(envId);
        if (values.yaml) {
          if (out.json) {
            throw new UsageError(
              "--yaml and --json are two formats; pick one",
              true,
            );
          }
          // the names only; a key that can't list them still exports the file
          const secrets = await api.listSecrets(envId).catch((err: unknown) => {
            if (err instanceof ApiError && err.status !== 404) return undefined;
            throw err;
          });
          // the export ends in a newline of its own, which `result` would double
          out.result(raw, envYaml(env, secrets).replace(/\n$/, ""));
          return 0;
        }
        const lines = [envLine(env), runtimeLine(env)];
        if (env.codexAccount) lines.push(`codex account: ${env.codexAccount}`);
        if (env.sprites === "v2") lines.push(spritesLine(env));
        if (env.isolation === "per-agent") lines.push(isolationLine);
        const memory = memoryLine(env);
        if (memory !== undefined) lines.push(memory);
        if (env.owner !== null) lines.push(`owner: ${env.owner}`);
        if (env.refresh !== "") lines.push(refreshLine(env));
        if (env.webhook) lines.push(webhookLine(env.webhook));
        if (env.claudeCredential !== null || env.claudeFallback !== "api-key") {
          lines.push(claudeLine(env));
        }
        // `at` moves on every failure; `message` repeats `error`, so only the next step is printed
        if (env.health) {
          lines.push(
            `health: unreachable (last error ${env.health.at}): ${env.health.error}`,
            `  if it stays that way, sky env rebuild ${env.id} rebuilds it`,
          );
        }
        if (env.failure) {
          lines.push(`failed at step ${env.failure.step}`);
          const tail = env.failure.stderr.trimEnd();
          if (tail !== "") lines.push(tail.replace(/^/gm, "  "));
        }
        out.result(raw, lines.join("\n"));
        return 0;
      };
    }
    if (sub === "delete") {
      const ref = onlyEnv(sub, rest);
      // the delete cascades to every agent, run and event and can't be undone
      return async (api, io, out) => {
        const canAsk =
          io.stdin.isTTY && io.stderrIsTTY && !out.json && !io.env.CI;
        if (!values.yes && !canAsk) {
          throw new UsageError(`refusing to delete ${ref} without --yes`);
        }
        const target = await resolveEnv(api, ref, out);
        if (target === undefined) return 1;
        const envId = target.id;
        if (!values.yes) {
          const answer = await io.stdin.prompt(
            `permanently delete ${target.name} (${envId}) and all its agents, runs and events? [y/N] `,
          );
          if (!/^y(es)?$/i.test(answer.trim())) {
            out.progress("nothing deleted");
            return 1;
          }
        }
        try {
          await api.deleteEnvironment(envId);
        } catch (err) {
          const webhookIds = filteringWebhookIds(err);
          if (webhookIds === undefined || out.json) throw err;
          return out.fail(
            "webhooks_filter",
            `webhooks filter on ${target.name} (${envId}): ${webhookIds.join(", ")}; delete them first with sky webhook delete <id>`,
          );
        }
        // the API answers 204, so --json gets an object of its own rather than nothing
        out.result({ id: envId, deleted: true }, `deleted ${envId}`);
        return 0;
      };
    }
    if (sub === "retry") {
      const ref = onlyEnv(sub, rest);
      return async (api, _io, out) => {
        const envId = await resolveEnvId(api, ref, out);
        if (envId === undefined) return 1;
        const { raw, env } = await api.retryEnvironment(envId);
        out.result(raw, envLine(env));
        return 0;
      };
    }
    if (sub === "rebuild") {
      const ref = onlyEnv(sub, rest);
      // the rebuild removes every agent's worktree and can't be undone, so it asks as a delete does
      return async (api, io, out) => {
        const canAsk =
          io.stdin.isTTY && io.stderrIsTTY && !out.json && !io.env.CI;
        if (!values.yes && !canAsk) {
          throw new UsageError(`refusing to rebuild ${ref} without --yes`);
        }
        const target = await resolveEnv(api, ref, out);
        if (target === undefined) return 1;
        const envId = target.id;
        const confirm = async (question: string) => {
          const answer = await io.stdin.prompt(question);
          return /^y(es)?$/i.test(answer.trim());
        };
        if (
          !values.yes &&
          !(await confirm(
            `rebuild ${target.name} (${envId}) from its repo and setup? Its agents are kept and start new worktrees on their next run [y/N] `,
          ))
        ) {
          out.progress("nothing rebuilt");
          return 1;
        }
        let rebuilt: Awaited<ReturnType<typeof api.rebuildEnvironment>>;
        // what a forced rebuild loses, for --json to carry
        let lost: Record<string, unknown> | undefined;
        try {
          rebuilt = await api.rebuildEnvironment(envId, false);
        } catch (err) {
          const work = unpublishedWork(err);
          if (work === undefined) throw err;
          const lines = unpublishedLines(work);
          const { message: _, ...fields } = work;
          if (!values.force) {
            return out.fail(
              "unpublished_work",
              `${target.name} (${envId}) has work that exists only on its sprite, and a rebuild would lose it`,
              work.checked === "records"
                ? `${lines.join("\n")}\nthe sprite isn't answering, so nothing can be published from it; run sky env rebuild ${ref} --force to rebuild anyway and lose whatever is only there`
                : `${lines.join("\n")}\nhave each agent publish it first (for example sky agent follow-up ${work.agents[0]?.agentId} --prompt="publish your work"), or run sky env rebuild ${ref} --force to rebuild anyway and lose it`,
              fields,
            );
          }
          lost = fields;
          if (!out.json) {
            out.progress(
              `rebuilding ${target.name} (${envId}) ${work.checked === "records" ? "may lose" : "loses"} this work:\n${lines.map((line) => `  ${line}`).join("\n")}`,
            );
          }
          if (!values.yes && !(await confirm("lose it and rebuild? [y/N] "))) {
            out.progress("nothing rebuilt");
            return 1;
          }
          rebuilt = await api.rebuildEnvironment(envId, true);
        }
        // after a refusal the printed list already said the sprite could not be read; without one, a
        // records-only check let the rebuild through only because no agent had run
        if (lost === undefined && rebuilt.rebuildCheck && !out.json) {
          out.warn(
            `could not read the sprite (${rebuilt.rebuildCheck.unreachable}), so its worktrees weren't checked for unpublished work (no agent had run)`,
          );
        }
        out.result(
          values.force
            ? {
                ...asObject(rebuilt.raw),
                lost: lost ?? {
                  agents: [],
                  ...(rebuilt.rebuildCheck ?? { checked: "sprite" }),
                },
              }
            : rebuilt.raw,
          envLine(rebuilt.env),
        );
        return 0;
      };
    }
    if (sub === "set-claude") {
      const [ref, credential, ...extra] = rest;
      if (ref === undefined || credential === undefined || extra.length > 0) {
        throw new UsageError(
          "env set-claude takes <env> <name|api-key|api-key:<name>|pool|default> [--pool=<names>] [--fallback=api-key|none]",
          true,
        );
      }
      if (credential === GATEWAY_CREDENTIAL) {
        throw new UsageError(
          "ai-gateway is the environment's own AI_GATEWAY_API_KEY secret, not a Claude credential; set it with sky secret set <env> AI_GATEWAY_API_KEY",
          true,
        );
      }
      if (
        credential !== "default" &&
        !ClaudeCredentialName.safeParse(credential).success
      ) {
        throw new UsageError(
          `${JSON.stringify(credential)} is not a credential name: use a subscription's name, api-key, api-key:<name>, pool or default`,
          true,
        );
      }
      if (values.pool !== undefined && credential !== "pool") {
        throw new UsageError("--pool goes with the credential pool", true);
      }
      const poolNames = parsePool(values.pool);
      const fallback =
        values.fallback === undefined
          ? undefined
          : ClaudeFallback.safeParse(values.fallback);
      if (fallback && !fallback.success) {
        throw new UsageError("--fallback is api-key or none", true);
      }
      return async (api, _io, out) => {
        const envId = await resolveEnvId(api, ref, out);
        if (envId === undefined) return 1;
        const { raw, env } = await api.patchEnvironment(envId, {
          claudeCredential: credential === "default" ? null : credential,
          // only --pool changes the list: --fallback alone must not widen an ordered pool
          ...(poolNames !== undefined && { claudePool: poolNames }),
          ...(fallback?.success && { claudeFallback: fallback.data }),
        });
        out.result(raw, `${envLine(env)}\n${claudeLine(env)}`);
        return 0;
      };
    }
    if (sub === "set-codex") {
      const [ref, value, ...extra] = rest;
      const account = CodexEnvironmentAuth.nullable().safeParse(
        value === "none" ? null : value,
      );
      if (!ref || !account.success || extra.length) {
        throw new UsageError(
          "env set-codex takes <env> <account|api-key|none>",
          true,
        );
      }
      return async (api, _io, out) => {
        const id = await resolveEnvId(api, ref, out);
        if (id === undefined) return 1;
        const { raw, env } = await api.setEnvironmentCodex(id, account.data);
        out.result(
          raw,
          `${envLine(env)}\ncodex account: ${env.codexAccount ?? "none"}`,
        );
        return 0;
      };
    }
    if (sub === "set-runtime") {
      const [ref, runtime, ...extra] = rest;
      if (ref === undefined || runtime === undefined || extra.length > 0) {
        throw new UsageError(
          "env set-runtime takes <env> <claude-code|codex|fx|agy|default>",
          true,
        );
      }
      // default stores nothing, so the env follows its SKY_RUNTIME secret again
      const parsed =
        runtime === "default"
          ? ({ success: true, data: null } as const)
          : Runtime.safeParse(runtime);
      if (!parsed.success) {
        throw new UsageError(
          `${JSON.stringify(runtime)} is not a runtime: use claude-code, codex, fx, agy or default`,
          true,
        );
      }
      return async (api, _io, out) => {
        const envId = await resolveEnvId(api, ref, out);
        if (envId === undefined) return 1;
        if (
          parsed.data === "codex" ||
          parsed.data === "fx" ||
          parsed.data === "agy"
        ) {
          out.progress(
            `installing ${parsed.data === "codex" ? "Codex" : parsed.data} on the sandbox if it's missing; this can take a few minutes`,
          );
        }
        const { raw, env } = await api.setEnvironmentRuntime(
          envId,
          parsed.data,
        );
        out.result(raw, `${envLine(env)}\n${runtimeLine(env)}`);
        return 0;
      };
    }
    if (sub === "set-refresh") {
      const [ref, source, ...extra] = rest;
      if (ref === undefined || source === undefined || extra.length > 0) {
        throw new UsageError("env set-refresh takes <env> <@file|->", true);
      }
      if (source !== "-" && !source.startsWith("@")) {
        throw new UsageError(
          "env set-refresh takes @<file> or - (stdin), not the script itself",
          true,
        );
      }
      return async (api, io, out) => {
        let script: string;
        if (source === "-") {
          script = await io.stdin.readAll();
        } else {
          const file = source.slice(1);
          try {
            script = readFileSync(file, "utf8");
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            throw new UsageError(
              `cannot read ${file}${code ? ` (${code})` : ""}`,
            );
          }
        }
        const envId = await resolveEnvId(api, ref, out);
        if (envId === undefined) return 1;
        // empty clears it; the script is kept as written, a final newline included, as a YAML block has it
        const { raw, env } = await api.patchEnvironment(envId, {
          refresh: script,
        });
        out.result(raw, `${envLine(env)}\n${refreshLine(env)}`);
        return 0;
      };
    }
    throw new UsageError(
      sub === undefined
        ? "env needs a subcommand: list, show, delete, retry, rebuild, set-claude, set-codex, set-runtime or set-refresh"
        : `unknown env subcommand '${sub}'`,
      true,
    );
  },
};
