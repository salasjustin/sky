import { EventEmitter } from "node:events";
import type { CredentialsChangeReason, EnvironmentId } from "@sky/shared";

export type EnvironmentChange = "created" | "updated" | "deleted";

/** What changed; the frame a stream sends is read from its own database for its own principal. */
export type LiveSignal =
  | {
      kind: "environment";
      environmentId: EnvironmentId;
      change: EnvironmentChange;
    }
  | { kind: "credentials"; reason: CredentialsChangeReason };

const emitter = new EventEmitter().setMaxListeners(0);
const CHANNEL = "live";

const publish = (signal: LiveSignal) => emitter.emit(CHANNEL, signal);

/**
 * In-process wake-ups for state that isn't stored as events: environments and the Claude credentials.
 * Like `runEvents`, a signal carries no state; `/v1/stream` re-reads it after an await, so a publish
 * inside a transaction is safe for a row that exists. A delete is published after its commit, since a
 * deleted row reads the same as a rolled-back insert.
 */
export const liveEvents = {
  environmentChanged(
    environmentId: EnvironmentId,
    change: EnvironmentChange = "updated",
  ): void {
    publish({ kind: "environment", environmentId, change });
  },
  credentialsChanged(reason: CredentialsChangeReason): void {
    publish({ kind: "credentials", reason });
  },
  /** Calls `listener` with each signal; returns the unsubscribe. */
  subscribe(listener: (signal: LiveSignal) => void): () => void {
    emitter.on(CHANNEL, listener);
    return () => emitter.off(CHANNEL, listener);
  },
  listenerCount: () => emitter.listenerCount(CHANNEL),
};
