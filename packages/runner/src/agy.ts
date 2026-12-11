/**
 * The agy runtime, behind `SKY_RUNTIME=agy`: Google's Antigravity CLI, driven as `agy acp` over stdio.
 *
 * The protocol, the session loop, the approval policy and the brokered `publish`, `sync` and `fetch`
 * are the ones `fx.ts` runs (`runAcpSession`): `initialize` (protocol 1), `session/new` or
 * `session/resume` with the worktree as `cwd`, one `session/prompt`, `session/update` frames mapped to
 * run events, and every `session/request_permission` answered from the environment's approval policy
 * (`allow_once`, `reject_once`, `cancelled`, never `allow_always`). agy is never started with a flag
 * that skips its permission requests. But agy sends none for its terminal commands or file writes: it
 * runs them itself. What holds them is a PreToolUse hook the run installs (`agy-gate.ts`), which asks
 * the same policy and the same person through the runner. This file holds what is agy's own: how it is
 * credentialed, its argv, the hook's timeout, and how its refusals read.
 *
 * agy reaches its model one of two ways, and no Claude credential is used:
 * - `AGY_OAUTH_TOKEN` is written to `~/.gemini/antigravity-cli/antigravity-oauth-token`, mode 0600,
 *   by a rename so a file left by a killed run is replaced whole, and removed when the run ends (a
 *   runner that is killed leaves it until the next agy run replaces or removes it). It is never in
 *   agy's env, so neither it nor the agent's commands see it there; one sprite's concurrent agy runs
 *   share the file, so the first to end removes it for the others.
 * - `GEMINI_API_KEY` goes to agy's env, with `"modelProvider": "gemini"` in
 *   `~/.gemini/antigravity-cli/settings.json` (other keys kept). agy reads the key from its env, so the
 *   agent's own commands can read it too; this is the same exception fx makes for it.
 *
 * Optional: `SKY_AGY_BIN` (the binary, `/opt/sky/bin/agy` by default), `SKY_AGY_MODEL` and
 * `SKY_AGY_EFFORT` (agy's `--model` and `--effort`).
 */
import { spawn as spawnChild } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AGY_CREDENTIAL_SECRETS,
  AGY_OAUTH_SECRET,
  GEMINI_API_SECRET,
} from "@sky/shared";
import { isRecord } from "./acp.js";
import { installAgyHook } from "./agy-gate.js";
import { AGY_GATE_DEADLINE_ENV } from "./agy-hook.js";
import type { Config } from "./config.js";
import {
  type AcpRuntime,
  type FxDeps,
  fxInstructions,
  type GatewayUnavailable,
  gatewayUnavailable,
  runAcpSession,
} from "./fx.js";
import { childArgv } from "./memory-cap.js";

/** Where `provision.ts` installs agy; `SKY_AGY_BIN` overrides it. */
export const AGY_BIN = "/opt/sky/bin/agy";
/** The code an agy run fails with when it can't reach its model, or can't be made to ask before it runs commands; the API appends how to switch the environment's runtime. */
export const AGY_UNAVAILABLE = "agy_unavailable:";
/** The version Sky reports to agy in `initialize`; agy isn't pinned to a release. */
const AGY_CLIENT_VERSION = "1";

/** agy's config directory: `$HOME/.gemini/antigravity-cli`. */
export const agyDirOf = (env: NodeJS.ProcessEnv): string =>
  join(env.HOME || homedir(), ".gemini", "antigravity-cli");
/** The file agy reads its OAuth token from. */
export const agyTokenFileOf = (env: NodeJS.ProcessEnv): string =>
  join(agyDirOf(env), "antigravity-oauth-token");

/** Takes agy's model credentials out of `env`, as `withdrawFxCredentials` does fx's; `runAgySession` hands them out as narrowly as it can. */
export function withdrawAgyCredentials(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const held: NodeJS.ProcessEnv = {};
  for (const name of AGY_CREDENTIAL_SECRETS) {
    const value = env[name];
    if (value === undefined) continue;
    held[name] = value;
    delete env[name];
  }
  return held;
}

/** Writes `content` to `path` through a 0600 file of its own and a rename, so no earlier file or link at `path` is written through. */
function writePrivate(path: string, content: string): void {
  const pending = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(pending, content, { mode: 0o600, flag: "w" });
    renameSync(pending, path);
  } catch (error) {
    rmSync(pending, { force: true });
    throw error;
  }
}

/**
 * Adds `extra` (the Gemini model provider) to agy's `settings.json`, keeping its other keys; nothing is
 * written when `extra` is empty. Sky no longer writes `agentMode`, `toolPermission` or `permissions`
 * rules there as a guard: on `agy acp` they are inert (agy sends no permission request for a command
 * whatever they say), and a later agy that honoured them would ask twice, once through ACP and once
 * through the hook that really holds commands (`agy-gate.ts`). A run fails with `agy_unavailable:` when
 * the file can't be written.
 */
export function writeAgySettings(
  dir: string,
  extra: Record<string, unknown>,
): void {
  if (Object.keys(extra).length === 0) return;
  const path = join(dir, "settings.json");
  let settings: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isRecord(parsed)) settings = parsed;
  } catch {
    // none yet, or unreadable: a fresh one
  }
  try {
    writePrivate(
      path,
      `${JSON.stringify({ ...settings, ...extra }, null, 2)}\n`,
    );
  } catch (error) {
    throw new Error(
      `${AGY_UNAVAILABLE} agy can't be pointed at the Gemini key (${path} not writable: ${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/** How long past the approval wait the hook answers by itself, and how much further agy's own limit on the hook lies. */
const HOOK_SLACK_MS = 60_000;
const HOOK_LIMIT_MARGIN_S = 60;

// agy's own words for ACP error -32000; the runner keeps an error's message and not its code, and the
// code is too general (agy and fx use it for other failures) to stand in for the words
const AUTH_TEXT = /authentication required/i;

/** Whether what agy said means it has no usable sign-in, or Google refused the run for credit, rate or credential; out of credit wins. */
export function agyRefusal(said: string): GatewayUnavailable | undefined {
  const cause = gatewayUnavailable(said);
  if (cause) return cause;
  return AUTH_TEXT.test(said) ? "key" : undefined;
}

const CAUSE: Record<GatewayUnavailable, string> = {
  credit: "Google is out of quota for this environment's agy credential",
  rate: "Google rate-limited this run",
  key: `agy needs a sign-in and refused this environment's ${AGY_OAUTH_SECRET} or ${GEMINI_API_SECRET}`,
};

/** The run's error for a turn Google refused; the API appends how to switch the environment's runtime. */
export const agyUnavailable = (cause: GatewayUnavailable, said: string) =>
  `${AGY_UNAVAILABLE} ${CAUSE[cause]} (agy said: ${said.trim().slice(0, 300)})`;

const agyRuntime: AcpRuntime = {
  name: "agy",
  version: AGY_CLIENT_VERSION,
  unavailable: AGY_UNAVAILABLE,
  credentials: AGY_CREDENTIAL_SECRETS,
  gate: true,
  instructions: (options) => fxInstructions({ ...options, agent: "agy" }),
  refusal(said) {
    const cause = agyRefusal(said);
    return cause ? agyUnavailable(cause, said) : undefined;
  },
  async start({ config, deps, env, sessionEnv, childEnv, cwd, step, defer }) {
    const held = deps.gatewayEnv;
    const token = held[AGY_OAUTH_SECRET];
    const key = held[GEMINI_API_SECRET];
    if (!token && !key) {
      throw new Error(
        `${AGY_UNAVAILABLE} this environment has neither ${AGY_OAUTH_SECRET} nor ${GEMINI_API_SECRET}`,
      );
    }
    const dir = agyDirOf(sessionEnv);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    if (token) {
      const file = agyTokenFileOf(sessionEnv);
      defer(() => rmSync(file, { force: true }));
      writePrivate(file, token);
    } else if (key) {
      // a token file a killed run left would make agy sign in with it and not the key
      rmSync(agyTokenFileOf(sessionEnv), { force: true });
      childEnv[GEMINI_API_SECRET] = key;
    }
    writeAgySettings(dir, key && !token ? { modelProvider: "gemini" } : {});
    // the gate: agy runs its tools without asking over ACP, so every shell command and file change is
    // held by a PreToolUse hook that asks this runner. No hook, no run
    const deadlineMs = config.approvalWaitMs + HOOK_SLACK_MS;
    childEnv[AGY_GATE_DEADLINE_ENV] = String(deadlineMs);
    try {
      defer(
        installAgyHook({
          home: sessionEnv.HOME || homedir(),
          runId: config.runId,
          runner: deps.hookRunner ?? {
            execPath: process.execPath,
            script: process.argv[1],
          },
          timeoutSeconds: Math.min(
            2 ** 31 - 1,
            Math.ceil(deadlineMs / 1000) + HOOK_LIMIT_MARGIN_S,
          ),
        }),
      );
    } catch (error) {
      throw new Error(
        `${AGY_UNAVAILABLE} agy can't be made to ask before it runs commands (${error instanceof Error ? error.message : String(error)}), and Sky doesn't run it unguarded`,
      );
    }
    const bin = deps.bin ?? env.SKY_AGY_BIN ?? AGY_BIN;
    const child = await step("spawn", () =>
      (deps.spawn ?? spawnChild)(
        ...childArgv(bin, [
          "acp",
          "--disable-telemetry",
          ...(config.agyModel ? ["--model", config.agyModel] : []),
          ...(config.agyEffort ? ["--effort", config.agyEffort] : []),
        ]),
        { cwd, env: childEnv },
      ),
    );
    return { child, ...(config.agyModel && { model: config.agyModel }) };
  },
};

/** Runs one agy turn for the run and reports it; resolves to the process exit code. */
export const runAgySession = (config: Config, deps: FxDeps): Promise<0 | 1> =>
  runAcpSession(config, deps, agyRuntime);
