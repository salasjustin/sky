import { agents, type Db, environments, runs } from "@sky/db";
import type { RunId } from "@sky/shared";
import { eq, inArray } from "drizzle-orm";
import { eventText, redact } from "./redact.js";
import { recordEvent } from "./runs.js";
import {
  endKeepAwake,
  keepSpriteAwake,
  type SpriteOps,
  spriteVersionOf,
} from "./sprites.js";

/** How long each keep-awake lease lasts; the API allows an hour at most. */
export const LEASE_MS = 15 * 60_000;
/** How often the leases of the sprites with work are renewed; well inside `LEASE_MS`, so one missed renewal never lets a sprite go. */
export const RENEW_MS = 5 * 60_000;
// a call that takes longer than this is given up on, and tried again at the next renewal
const LEASE_CALL_TIMEOUT_MS = 10_000;

type Held = {
  /** Whether the last renewal failed, so one streak of failures is warned of once. */
  failing: boolean;
  /** The runs already warned in the current streak. */
  warned: Set<RunId>;
};

/**
 * Holds each v2 sprite that has a run working with a keep-awake lease, and lets it go when none does.
 * A lease is the sprite's, not a run's: each one replaces the last, so the decision is per sprite.
 * A run needs one while it is `starting` or `running`; a run waiting on a person doesn't, so its
 * sprite is free to idle. What a sprite needs is read from the stored runs on every `renew`, never
 * from memory alone, so a restarted API picks up the runs that were active. Only which sprites hold a
 * lease is in memory, so each is let go once.
 */
export function createLeases({
  db,
  log,
  nudgeDeliveries,
}: {
  db: Db;
  log: (line: string) => void;
  nudgeDeliveries: () => void;
}) {
  const held = new Map<string, Held>();

  /** The runs that need a lease, by v2 sprite. */
  function needed(): Map<string, RunId[]> {
    const rows = db
      .select({ runId: runs.id, spriteName: environments.spriteName })
      .from(runs)
      .innerJoin(agents, eq(runs.agentId, agents.id))
      .innerJoin(environments, eq(agents.envId, environments.id))
      .where(inArray(runs.status, ["starting", "running"]))
      .all();
    const bySprite = new Map<string, RunId[]>();
    for (const { runId, spriteName } of rows) {
      if (spriteVersionOf(spriteName) !== "v2") continue;
      bySprite.set(spriteName, [...(bySprite.get(spriteName) ?? []), runId]);
    }
    return bySprite;
  }

  /** Leaves `message` as a warning on each run, for a sprite whose lease keeps failing. */
  function warn(runIds: RunId[], message: string): void {
    try {
      db.transaction(
        (tx) => {
          for (const id of runIds)
            recordEvent(tx, id, "runner.warning", { message });
        },
        { behavior: "immediate" },
      );
      nudgeDeliveries();
    } catch (err) {
      log(
        `recording the warning of a failing keep-awake lease on ${runIds.join(", ")} failed: ${err}`,
      );
    }
  }

  async function renewOne(
    ops: SpriteOps,
    spriteName: string,
    runIds: RunId[],
  ): Promise<void> {
    const state = held.get(spriteName) ?? { failing: false, warned: new Set() };
    try {
      await keepSpriteAwake(ops, spriteName, LEASE_MS, {
        op: "keep-awake",
        timeoutMs: LEASE_CALL_TIMEOUT_MS,
      });
      state.failing = false;
      state.warned.clear();
      held.set(spriteName, state);
    } catch (err) {
      held.set(spriteName, state);
      const detail = err instanceof Error ? err.message : String(err);
      log(
        redact(
          `renewing the keep-awake lease of ${spriteName} failed: ${detail}`,
          [...ops.secrets.values()],
        ),
      );
      state.failing = true;
      const fresh = runIds.filter((id) => !state.warned.has(id));
      if (fresh.length === 0) return;
      for (const id of fresh) state.warned.add(id);
      warn(
        fresh,
        eventText(
          `keep-awake: could not hold sprite ${spriteName} awake: ${detail}; the sprite may idle while this run works, and a stop of its processes ends the run`,
          [...ops.secrets.values()],
        ),
      );
    }
  }

  async function release(ops: SpriteOps, spriteName: string): Promise<void> {
    // once: a sprite whose lease can't be ended is not asked again, and its lease lapses on its own
    held.delete(spriteName);
    try {
      await endKeepAwake(ops, spriteName, {
        op: "keep-awake-end",
        timeoutMs: LEASE_CALL_TIMEOUT_MS,
      });
    } catch (err) {
      log(
        redact(
          `ending the keep-awake lease of ${spriteName} failed: ${err}`,
          [...ops.secrets.values()],
        ),
      );
    }
  }

  /**
   * One renewal: every v2 sprite with a run starting or running gets its lease renewed, and every
   * sprite holding a lease that no run needs any more has it ended, once. Never throws.
   */
  async function renew(ops: SpriteOps): Promise<void> {
    try {
      const wanted = needed();
      const calls: Promise<void>[] = [];
      for (const [spriteName, runIds] of wanted) {
        calls.push(renewOne(ops, spriteName, runIds));
      }
      for (const spriteName of [...held.keys()]) {
        if (!wanted.has(spriteName)) calls.push(release(ops, spriteName));
      }
      await Promise.all(calls);
    } catch (err) {
      log(`renewing keep-awake leases failed: ${err}`);
    }
  }

  return {
    /**
     * Takes the lease of a v2 sprite now, for a run about to start or just woken; throws when the call
     * fails, which the caller logs, and the next renewal tries again.
     */
    async take(
      ops: SpriteOps,
      spriteName: string,
      options: { timeoutMs?: number } = {},
    ): Promise<void> {
      await keepSpriteAwake(ops, spriteName, LEASE_MS, {
        op: "hold",
        ...options,
      });
      const state = held.get(spriteName);
      held.set(spriteName, state ?? { failing: false, warned: new Set() });
    },
    renew,
    /** Renews at once and then every `everyMs`; the returned function stops it. */
    start(ops: SpriteOps, everyMs = RENEW_MS): () => void {
      void renew(ops);
      const timer = setInterval(() => void renew(ops), everyMs);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}

export type Leases = ReturnType<typeof createLeases>;
