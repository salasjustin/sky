import { z } from "zod";
import { AgentId, EnvironmentId } from "./ids.js";

export const AgentStatus = z.enum(["idle", "running", "waiting"]);
export type AgentStatus = z.infer<typeof AgentStatus>;

/**
 * What an agent is doing, read off its latest run: the run's status, except that a `waiting` run
 * splits by the kind of its open request (an approval request is `waiting_approval`, a question
 * `waiting_answer`).
 */
export const AgentState = z.enum([
  "queued",
  "starting",
  "running",
  "waiting_approval",
  "waiting_answer",
  "finished",
  "failed",
  "stopped",
]);
export type AgentState = z.infer<typeof AgentState>;

export const AGENT_LIST_DEFAULT_LIMIT = 50;
export const AGENT_LIST_MAX_LIMIT = 200;

/** Which of its archived and live agents a list returns. */
export const ArchivedFilter = z.enum(["false", "true", "all"]);
export type ArchivedFilter = z.infer<typeof ArchivedFilter>;

export const agentBranch = <Id extends AgentId>(agentId: Id) =>
  `claude/${agentId}` as const;

const UNSAFE_IN_BRANCH =
  /[\s\p{Cc}~^:?*[\\]|\.\.|@\{|\/\/|^[-/]|[/.]$|(?:^|\/)\.|\.lock(?:\/|$)|^@$|^HEAD$|^refs\//u;

/**
 * A branch name `git check-ref-format --branch` accepts, narrowed to one the API can start an agent
 * on: at most 255 characters, no Unicode whitespace, and never `@`, `HEAD` or a full `refs/` ref.
 */
export const BranchName = z
  .string()
  .min(1)
  .max(255)
  .refine((name) => !UNSAFE_IN_BRANCH.test(name), {
    message:
      "expected a git branch name: no whitespace, control characters, ~ ^ : ? * [ \\, '..', '@{' or '//'; not starting with '-', '/' or 'refs/'; not ending with '/' or '.'; no '/'-separated part starting with '.' or ending in '.lock'; not '@' or 'HEAD'",
  });
export type BranchName = z.infer<typeof BranchName>;

// the authority must be literally `github.com`: no userinfo, no port, no case or trailing-dot variant
const GITHUB_ORIGIN = /^https:\/\/github\.com(?:[/?#]|$)/;
// the URL parser drops tabs and newlines, trims edge controls and reads `\` as `/`, so any of them can move the host it reports
const UNSAFE_IN_URL = /[\s\p{Cc}\\]/u;

/**
 * `raw` as the URL parser serializes it (its `href`) when it is a plain `https://github.com/…` link;
 * null for any other scheme, host, userinfo or port, or one holding whitespace, a control character or `\`.
 */
export function githubHrefOf(raw: string): string | null {
  if (!GITHUB_ORIGIN.test(raw) || UNSAFE_IN_URL.test(raw)) return null;
  try {
    return new URL(raw).href;
  } catch {
    return null;
  }
}

/** A `https://github.com/…` URL, output as its `href`: the only kind a pull request or branch link may be, so no other href is served. */
export const GithubUrl = z
  .string()
  .refine((raw) => githubHrefOf(raw) !== null, {
    message:
      "expected an https://github.com/ URL with no userinfo, port, whitespace, control characters or '\\'",
  })
  .overwrite((raw) => githubHrefOf(raw) ?? raw);

/** The pull request an agent's publish opened or found, or a lookup found from its branch. */
export const AgentPullRequest = z.object({
  number: z.int().positive(),
  url: GithubUrl,
});
export type AgentPullRequest = z.infer<typeof AgentPullRequest>;

export const Agent = z
  .object({
    id: AgentId,
    envId: EnvironmentId,
    /** Claude session id; null until the agent's first run starts a session. */
    sessionId: z.string().min(1).nullable(),
    branch: z.templateLiteral(["claude/", AgentId]),
    /** The existing GitHub branch this agent works on and publishes to; null when it publishes its own `branch`. */
    remoteBranch: BranchName.nullable(),
    pullRequest: AgentPullRequest.nullable(),
    status: AgentStatus,
    /** When the agent was archived; an archived agent takes no more runs. */
    archivedAt: z.iso.datetime().nullable(),
  })
  .refine((agent) => agent.branch === agentBranch(agent.id), {
    path: ["branch"],
    message: "branch must be claude/<agentId>",
  });
export type Agent = z.infer<typeof Agent>;
