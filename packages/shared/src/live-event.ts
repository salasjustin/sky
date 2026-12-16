import { z } from "zod";
import { ClaudeCredentialList } from "./claude-credential.js";
import { Environment, EnvironmentMemory } from "./environment.js";
import { EnvironmentId } from "./ids.js";
import { EnvironmentHealth } from "./rebuild.js";

/**
 * The frames `GET /v1/stream` sends beside run events when state changes. Nothing is stored: a frame
 * has no SSE `id`, is never replayed on reconnect, and says what is current, so a client swaps it in.
 */
export const LiveEventType = z.enum([
  "environment.created",
  "environment.updated",
  "environment.deleted",
  "claude_credentials.changed",
]);
export type LiveEventType = z.infer<typeof LiveEventType>;

/** One environment as `GET /v1/environments` lists it. */
export const EnvironmentListItem = Environment.extend({
  memory: EnvironmentMemory,
  health: EnvironmentHealth.nullable(),
  /** A failed environment's step and its output's tail; null otherwise. */
  failure: z.object({ step: z.string(), stderr: z.string() }).nullable(),
  createdAt: z.iso.datetime(),
  /** Its agents whose latest run is active or whose pull request is open, draft or not yet looked up; from stored state, never GitHub. */
  buildingCount: z.int().min(0),
  /** Whether it has a `GITHUB_CONNECTOR` connector secret, without which no pull request can be looked up. */
  hasGithub: z.boolean(),
});
export type EnvironmentListItem = z.infer<typeof EnvironmentListItem>;

/** An environment created, changed (its settings, owner, status or health) or deleted; `environment` is null once deleted. */
export const EnvironmentLiveEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.enum(["environment.created", "environment.updated"]),
    environmentId: EnvironmentId,
    environment: EnvironmentListItem,
  }),
  z.object({
    type: z.literal("environment.deleted"),
    environmentId: EnvironmentId,
    environment: z.null(),
  }),
]);
export type EnvironmentLiveEvent = z.infer<typeof EnvironmentLiveEvent>;

/** What changed the credentials: the last change in a burst, which goes out as one frame. */
export const CredentialsChangeReason = z.enum([
  "order",
  "pool",
  "usage",
  "limit",
  "credit",
  "email",
  "secret",
]);
export type CredentialsChangeReason = z.infer<typeof CredentialsChangeReason>;

/** The credentials changed; `data` is what `GET /v1/claude-credentials` now answers. Admin only. */
export const CredentialsLiveEvent = z.object({
  type: z.literal("claude_credentials.changed"),
  reason: CredentialsChangeReason,
  data: ClaudeCredentialList,
});
export type CredentialsLiveEvent = z.infer<typeof CredentialsLiveEvent>;

export const LiveEvent = z.discriminatedUnion("type", [
  EnvironmentLiveEvent,
  CredentialsLiveEvent,
]);
export type LiveEvent = z.infer<typeof LiveEvent>;

// LiveEventType must list exactly LiveEvent's types: the stream's `?types` filter and its unfiltered set (apps/api account-events.ts) come from it
true satisfies [LiveEventType, LiveEvent["type"]] extends [
  LiveEvent["type"],
  LiveEventType,
]
  ? true
  : never;
