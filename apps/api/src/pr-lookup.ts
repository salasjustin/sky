import { randomUUID } from "node:crypto";
import { agents, type Db } from "@sky/db";
import {
  type EnvironmentId,
  githubHrefOf,
  PullRequestState,
} from "@sky/shared";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  type AgentFacts,
  agentFactsIn,
  buildingSummaryOf,
} from "./building.js";
import { isActiveState, isFinalPr } from "./building-rule.js";
import { liveEvents } from "./live-events.js";
import { envFile, REPO_DIR, RUNNER } from "./provision.js";
import { type KnownSecrets, redact } from "./redact.js";
import type { BundleInstaller } from "./runner-bundle.js";
import { openEnvSecrets } from "./secrets.js";
import { execInSprite, type SpriteOps, writeSpriteFile } from "./sprites.js";

// the connector and gateway ride in a file, as branch-check's do: an exec's argv reaches the sprite as URL query params;
// the shell removes it once read, so an API lost mid-lookup leaves no secret behind
const LOOK_UP = `. "$1" && rm -f "$1" && exec node ${RUNNER} pr-lookup --deadline-ms "$3" "$2"`;
// what the runner's GitHub calls leave of the refresh's budget: node's start, its output, the exec's round trip
const RUNNER_OVERHEAD_MS = 3_000;
// the runner's own cap on items
const MAX_ITEMS = 50;
const TAIL_CHARS = 2000;
// a panel opened again within this long after an ok lookup answers from it rather than waking the sprite
const FRESH_FOR_MS = 60_000;

const Timestamp = z.iso.datetime({ offset: true });
const Output = z.object({
  results: z.array(
    z.union([
      z.object({
        key: z.string(),
        status: z.literal("found"),
        number: z.int().positive(),
        url: z.string().max(500),
        title: z.string(),
        state: PullRequestState,
        mergedAt: Timestamp.nullable(),
        closedAt: Timestamp.nullable(),
        // absent from an older runner
        createdAt: Timestamp.optional(),
      }),
      z.object({ key: z.string(), status: z.enum(["none", "error"]) }),
    ]),
  ),
});
type Found = Extract<
  z.infer<typeof Output>["results"][number],
  { status: "found" }
>;

export type LookupOutcome = "ok" | "failed";

type Env = { id: EnvironmentId; name: string; spriteName: string };

type Deps = {
  db: Db;
  secretEncryptionKey: Buffer;
  secrets: KnownSecrets;
  sprites: SpriteOps;
  ensureBundle: BundleInstaller;
  log: (line: string) => void;
  /** How long a refresh may take in all, the sprite's wake included. */
  timeoutMs: number;
};

/**
 * Which agents a refresh asks about, newest first: a pull request not yet merged or closed by its
 * number (a final one is never asked again), and an agent with none whose run is active or that has
 * published, by its head branch.
 */
export function lookupItems(facts: AgentFacts[]) {
  return facts
    .filter((a) =>
      a.prNumber !== null
        ? !isFinalPr(a.prState)
        : isActiveState(a.runState) || a.publishedBranch !== null,
    )
    .sort((a, b) => (b.changedAt ?? "").localeCompare(a.changedAt ?? ""))
    .slice(0, MAX_ITEMS)
    .map((a) => ({
      key: a.id,
      number: a.prNumber,
      branch:
        (a.prNumber === null ? a.publishedBranch : null) ??
        a.remoteBranch ??
        a.branch,
    }));
}

const lastLine = (stdout: string) => stdout.trim().split("\n").at(-1) ?? "";

const parseOutput = (stdout: string) => {
  try {
    return Output.safeParse(JSON.parse(lastLine(stdout))).data;
  } catch {
    return undefined;
  }
};

// GitHub's `2026-12-12T09:30:00Z`, in the form the API writes every timestamp
const isoOf = (at: string | null) =>
  at === null ? null : new Date(at).toISOString();

/**
 * Whether a pull request found by head branch is the agent's: a branch name can be reused, so a
 * merged or closed one counts only if it was opened after the agent was created.
 */
const isAdoptable = (found: Found, agentCreatedAt: string) =>
  !isFinalPr(found.state) ||
  (found.createdAt !== undefined &&
    Date.parse(found.createdAt) > Date.parse(agentCreatedAt));

const cacheOf = (found: Found, at: string) => ({
  prUrl: found.url,
  prTitle: found.title,
  prState: found.state,
  prClosedAt: isoOf(found.mergedAt ?? found.closedAt),
  prLookedUpAt: at,
});

/**
 * Refreshes an environment's pull requests from GitHub through ONE `pr-lookup` exec in its sprite,
 * time-boxed, one at a time per environment (a caller arriving mid-refresh shares it). A `found`
 * result updates the agent's last-known state, and a by-branch find records the pull request; `none`
 * and `error` change nothing, since a by-number error is no proof the pull request is gone. Never
 * rejects: a failure is logged redacted and comes back as `failed`.
 */
export function createPrLookup({
  db,
  secretEncryptionKey,
  secrets,
  sprites,
  ensureBundle,
  log,
  timeoutMs,
}: Deps) {
  const inflight = new Map<EnvironmentId, Promise<LookupOutcome>>();
  const outcomes = new Map<EnvironmentId, LookupOutcome>();
  const okAt = new Map<EnvironmentId, number>();

  function apply(
    env: Env,
    asked: ReturnType<typeof lookupItems>,
    results: Found[],
    createdAtOf: Map<string, string>,
  ) {
    const before = buildingSummaryOf(db, env.id).buildingCount;
    const at = new Date().toISOString();
    const askedByKey = new Map<string, (typeof asked)[number]>(
      asked.map((item) => [item.key, item]),
    );
    db.transaction((tx) => {
      for (const found of results) {
        const item = askedByKey.get(found.key);
        if (!item) continue;
        const { key: id, number } = item;
        // a run that ended with another pull request meanwhile keeps it
        if (number !== null) {
          tx.update(agents)
            .set(cacheOf(found, at))
            .where(and(eq(agents.id, id), eq(agents.prNumber, number)))
            .run();
        } else {
          const createdAt = createdAtOf.get(id);
          if (createdAt === undefined || !isAdoptable(found, createdAt)) {
            continue;
          }
          tx.update(agents)
            .set({ prNumber: found.number, ...cacheOf(found, at) })
            .where(and(eq(agents.id, id), isNull(agents.prNumber)))
            .run();
        }
      }
    });
    if (buildingSummaryOf(db, env.id).buildingCount !== before) {
      liveEvents.environmentChanged(env.id);
    }
  }

  async function lookUp(
    env: Env,
    signal: AbortSignal,
    deadline: number,
  ): Promise<LookupOutcome> {
    const facts = agentFactsIn(db, [env.id]);
    const asked = lookupItems(facts);
    if (asked.length === 0) return "ok";
    let known: string[] = [];
    const scrub = (text: string) =>
      redact(text, [...secrets.values(), ...known]).slice(-TAIL_CHARS);
    const failed = (detail: string) => {
      log(`pr lookup in environment ${env.name} failed: ${scrub(detail)}`);
      return "failed" as const;
    };
    // per lookup, so two in one sprite never remove each other's files
    const id = randomUUID();
    const envFilePath = `/tmp/sky-pr-lookup-${id}.env`;
    const inputPath = `/tmp/sky-pr-lookup-${id}.json`;
    try {
      // in the try: a value that won't decrypt is a failed lookup, not a 500
      const pulled = openEnvSecrets(db, secretEncryptionKey, env.id, [
        "GITHUB_CONNECTOR",
        "GITHUB_GATEWAY_URL",
      ]);
      known = [...pulled.values()];
      await ensureBundle(env.spriteName, `pr-lookup-${id}`);
      // in the try: a write that errors client-side may still have landed
      await writeSpriteFile(
        sprites,
        env.spriteName,
        envFilePath,
        envFile(pulled),
        {
          op: "write-pr-lookup-env",
          mode: 0o600,
          known,
        },
      );
      await writeSpriteFile(
        sprites,
        env.spriteName,
        inputPath,
        JSON.stringify({ items: asked }),
        { op: "write-pr-lookup-input", mode: 0o600, known },
      );
      // the wake, install and writes have spent part of the budget; the runner holds to what is left
      const runnerMs = Math.max(0, deadline - Date.now() - RUNNER_OVERHEAD_MS);
      const out = await execInSprite(
        sprites,
        env.spriteName,
        [
          "sh",
          "-c",
          LOOK_UP,
          "sh",
          envFilePath,
          inputPath,
          String(Math.floor(runnerMs)),
        ],
        { op: "pr-lookup", cwd: REPO_DIR, known, signal, timeoutMs },
      );
      if (signal.aborted) return "failed";
      const output = out.exitCode === 0 ? parseOutput(out.stdout) : undefined;
      if (!output) {
        return failed(
          out.exitCode === 0
            ? "its output isn't the pr-lookup contract"
            : out.stderr.trim() || `exited with code ${out.exitCode}`,
        );
      }
      // a link to anywhere but GitHub is never stored, so never served
      const found = output.results.flatMap((r): Found[] => {
        if (r.status !== "found") return [];
        const url = githubHrefOf(r.url);
        return url === null ? [] : [{ ...r, url }];
      });
      apply(env, asked, found, new Map(facts.map((a) => [a.id, a.createdAt])));
      // exit 0 means at least one result wasn't an error
      return "ok";
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    } finally {
      // the env file too, for a shell that never ran; the lookup's outcome stands, a file left behind is only logged
      await execInSprite(
        sprites,
        env.spriteName,
        ["rm", "-f", envFilePath, inputPath],
        { op: "rm-pr-lookup-files", known },
      )
        .then((out) => {
          if (out.exitCode !== 0) throw new Error(out.stderr.trim());
        })
        .catch((err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err);
          log(
            `sprite ${env.spriteName} may have kept ${inputPath} or ${envFilePath} after a pr lookup: ${scrub(detail)}`,
          );
        });
    }
  }

  /**
   * `answer` is the lookup's outcome, or `failed` at the time box; `settled` resolves once the
   * lookup itself has ended, which an abandoned one does later, still cleaning up in the sprite.
   */
  function timeBoxed(env: Env) {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<LookupOutcome>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        log(
          `pr lookup in environment ${env.name} failed: no answer in ${timeoutMs / 1000} s`,
        );
        resolve("failed");
      }, timeoutMs);
    });
    const deadline = Date.now() + timeoutMs;
    const looked = lookUp(env, controller.signal, deadline).catch(
      () => "failed" as const,
    );
    const answer = Promise.race([looked, late]).finally(() =>
      clearTimeout(timer),
    );
    return { answer, settled: looked.then(() => undefined) };
  }

  return {
    /** The last refresh's outcome; `ok` when none has been tried since the server started. */
    lastOutcome: (envId: EnvironmentId): LookupOutcome =>
      outcomes.get(envId) ?? "ok",
    /**
     * A caller arriving while a lookup is in flight shares its answer, and while one abandoned at
     * the time box is still ending, gets that `failed` at once rather than starting a second. Within
     * 60 s of the last lookup's answer, if it was `ok`, a caller gets `ok` again without one, unless
     * `force`; after a `failed` one the next caller asks again.
     */
    refresh(env: Env, { force = false } = {}): Promise<LookupOutcome> {
      const running = inflight.get(env.id);
      if (running) return running;
      const last = okAt.get(env.id);
      if (!force && last !== undefined && Date.now() - last < FRESH_FOR_MS) {
        return Promise.resolve("ok");
      }
      const { answer, settled } = timeBoxed(env);
      const refreshed = answer.then((outcome) => {
        outcomes.set(env.id, outcome);
        if (outcome === "ok") okAt.set(env.id, Date.now());
        else okAt.delete(env.id);
        return outcome;
      });
      inflight.set(env.id, refreshed);
      void Promise.all([refreshed, settled]).then(() =>
        inflight.delete(env.id),
      );
      return refreshed;
    },
  };
}

export type PrLookup = ReturnType<typeof createPrLookup>;
