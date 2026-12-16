import { Runtime } from "@sky/shared";

/** The env-secret (or run envVar) a runtime the environment doesn't store is read from. */
export const RUNTIME_VARIABLE = "SKY_RUNTIME";

/**
 * The runtime a launch runs on: the environment's stored one, else the `SKY_RUNTIME` its secrets or
 * the run's envVars set, else Claude Code. A value that names no runtime counts as unset; the runner
 * would refuse it anyway.
 */
export function effectiveRuntime(
  stored: Runtime | null,
  variable: string | undefined,
): Runtime {
  if (stored) return stored;
  const parsed = Runtime.safeParse(variable);
  return parsed.success ? parsed.data : "claude-code";
}

const RUNTIME_NAMES: Record<Runtime, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  fx: "fx",
  agy: "Antigravity (agy)",
};

export const runtimeName = (runtime: Runtime) => RUNTIME_NAMES[runtime];

/** The shell word for an environment name, quoted when it holds anything but a plain name's characters. */
const shellWord = (word: string) =>
  /^[A-Za-z0-9._@%+=:,/-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", "'\\''")}'`;

/** The command that moves the environment to `to`. */
export const switchCommand = (envName: string, to: Runtime) =>
  `sky env set-runtime ${shellWord(envName)} ${to}`;

/** `message` with the command that moves its environment to `to` appended. */
export const withSwitch = (message: string, envName: string, to: Runtime) =>
  `${message}; to run this environment on ${runtimeName(to)} instead: ${switchCommand(envName, to)}`;

/** The code a Claude run that can't run on any credential fails with. */
export const CLAUDE_UNAVAILABLE = "claude_unavailable:";
/** Codex installation, direct OpenAI sign-in, GPT model or usage limit failure. */
export const CODEX_UNAVAILABLE = "codex_unavailable:";
/** The code an fx run fails with for the same reasons: a refused or missing gateway key, or an fx install that failed. */
export const FX_UNAVAILABLE = "fx_unavailable:";
/** The code an `agy` run fails with for the same reasons: a refused or missing credential, or an agy install that failed. */
export const AGY_UNAVAILABLE = "agy_unavailable:";

/**
 * The prompt of a follow-up whose agent's last session ran on the other runtime, which can't resume
 * it: a short note, then the task.
 */
export function crossRuntimePrompt(input: {
  prompt: string;
  from: Runtime;
  to: Runtime;
  branch: string;
  summary: string | null;
}): string {
  const summary = input.summary?.trim()
    ? input.summary.trim()
    : "(the last run recorded no summary)";
  return [
    `Note from Sky: this agent's earlier work ran on ${runtimeName(input.from)}, and this environment now runs on ${runtimeName(input.to)}, so that session can't be resumed and this is a fresh one. The branch \`${input.branch}\` you are on holds the earlier work's commits; read its log and diff for what is done. The last run's summary:`,
    "",
    summary,
    "",
    "---",
    "",
    input.prompt,
  ].join("\n");
}

/** Human-readable label for a Codex auth binding (`chatgpt:<name>`, `api-key`, or legacy `gateway`). */
export function codexAuthLabel(auth: string): string {
  if (auth === "api-key") return "OpenAI API key (api-key)";
  if (auth === "gateway") return "Vercel AI Gateway (legacy)";
  if (auth.startsWith("chatgpt:")) {
    return `ChatGPT subscription "${auth.slice("chatgpt:".length)}"`;
  }
  return auth;
}

/**
 * The prompt of a Codex follow-up whose agent's previous Codex thread used a different provider or
 * account: starts a fresh thread on the agent's branch with the latest available summary.
 */
export function crossCodexAuthPrompt(input: {
  prompt: string;
  from: string;
  to: string;
  branch: string;
  summary: string | null;
}): string {
  const summary = input.summary?.trim()
    ? input.summary.trim()
    : "(no summary is available)";
  const reason =
    input.from === input.to
      ? "Sky cannot confirm that the earlier Codex thread belongs to the current connection"
      : `this agent's earlier Codex thread ran under ${codexAuthLabel(input.from)}, and this environment now uses ${codexAuthLabel(input.to)}`;
  return [
    `Note from Sky: ${reason}, so that thread can't be resumed and this is a fresh one. The branch \`${input.branch}\` you are on holds the earlier work's commits; read its log and diff for what is done. Most recent available summary:`,
    "",
    summary,
    "",
    "---",
    "",
    input.prompt,
  ].join("\n");
}

/**
 * Actionable refusal when an environment tries to switch to or launch Codex without direct OpenAI
 * authentication configured (including gateway-only environments that only hold `AI_GATEWAY_API_KEY`).
 */
export function codexDirectAccessMessage(
  envName: string,
  hasGatewayKey: boolean,
): string {
  const target = shellWord(envName);
  const directSetup = `connect a ChatGPT subscription (sky codex-accounts connect <name> && sky env set-codex ${target} <name>) or opt into direct OpenAI API-key billing (sky secret set ${target} SKY_CODEX_OPENAI_API_KEY && sky env set-codex ${target} api-key)`;
  if (hasGatewayKey) {
    return `Codex requires direct OpenAI access. To keep using Vercel AI Gateway, retain AI_GATEWAY_API_KEY, set SKY_FX_PROVIDER=gateway and switch to fx (${switchCommand(envName, "fx")}), or configure direct Codex access: ${directSetup}`;
  }
  return `this environment has no direct Codex authentication configured; ${directSetup}, or configure AI_GATEWAY_API_KEY, set SKY_FX_PROVIDER=gateway and switch to fx (${switchCommand(envName, "fx")})`;
}
