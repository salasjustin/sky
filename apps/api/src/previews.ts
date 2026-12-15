import { createHash, randomBytes } from "node:crypto";
import {
  APIError,
  type ServiceLogEvent,
  type ServiceRequest,
} from "@fly/sprites";
import { agents, type Db, environments, previews } from "@sky/db";
import {
  type AgentId,
  type EnvironmentId,
  PREVIEW_APP_SERVICE,
  PREVIEW_BUILD_NONE,
  PREVIEW_LINK_PATH,
  PREVIEW_PROXY_PORT,
  PREVIEW_PROXY_SERVICE,
  type PreviewStart,
  type PreviewState,
} from "@sky/shared";
import { and, eq, inArray, lte } from "drizzle-orm";
import { canUseEnv, ownAgents, type Principal } from "./auth.js";
import type { Config } from "./config.js";
import {
  envFile,
  REPO_DIR,
  RUNNER,
  WITH_PACKAGE_MANAGERS,
  WORKTREES_DIR,
} from "./provision.js";
import {
  cut,
  type KnownSecrets,
  REDACTED,
  REDACTION_MARGIN,
  redact,
  redactAt,
  redactSpans,
} from "./redact.js";
import type { BundleInstaller } from "./runner-bundle.js";
import {
  CONNECTOR_NAMES,
  hasConnectorSecret,
  isReservedName,
  openEnvSecrets,
  redactableSecrets,
} from "./secrets.js";
import {
  clientFor,
  execInSprite,
  execLogged,
  putV2Service,
  removeSpritePath,
  type SpriteOps,
  SpriteTimeoutError,
  spriteCall,
  spriteVersionOf,
  type V2ServiceDefinition,
  v2ServiceLogs,
  v2ServiceRuntime,
  v2ServiceStatus,
  writeSpriteFile,
} from "./sprites.js";

// how long a created service is watched for an immediate exit; one that dies in this window fails the start,
// with its last output. Sprites 1 watches for it, in the create's own stream; on Sprites 2 the API waits it out
const WATCH_MS = 2_000;
const WATCH = `${WATCH_MS / 1000}s`;
const OUTPUT_TAIL = 1500;
// the most of a v2 runtime's `error` a failed start's detail carries, in front of the log's tail. With the
// error at this cap and its truncation marker, the detail is at most about 1,860 of its 2,000 characters;
// uncapped, an error past about 360 characters would push the newest output, the part an operator reads
// first, off the end of the detail
const V2_ERROR_MAX = 200;

/** How long the one-off production build may run before it is stopped. */
export const BUILD_CAP_MS = 15 * 60_000;
// how long the app has, once its service exists, to listen on its port, and how often that is asked
const READY_TIMEOUT_MS = 120_000;
const READY_POLL_MS = 2_000;
// a start's row outlives its build cap by this, until the start succeeds and extends it to the TTL
const START_GRACE_MS = 5 * 60_000;
// a failed preview stays readable this long, then the sweep removes it
const FAILED_KEEP_MS = 10 * 60_000;

// exits 10 when something listens on port $1: the kernel's table of listening TCP sockets (state 0A), v4 and v6
const PORT_HELD = `hex=$(printf '%04X' "$1"); cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v p=":$hex" '$4 == "0A" && toupper($2) ~ p "$" { held = 1 } END { exit (held ? 10 : 0) }'`;
const HELD = 10;

// which package manager's lockfile the worktree holds, as the exit status: the first of pnpm, yarn, bun, npm; 0 for none
const LOCKFILES = `for f in pnpm-lock.yaml:10 yarn.lock:11 bun.lock:12 bun.lockb:12 package-lock.json:13; do [ -e "\${f%%:*}" ] && exit "\${f##*:}"; done; exit 0`;
const MANAGERS = {
  10: { build: "pnpm build", start: "pnpm start" },
  11: { build: "yarn build", start: "yarn start" },
  12: { build: "bun run build", start: "bun run start" },
  13: { build: "npm run build", start: "npm start" },
} as const;

// the user's command, whole, as $1 of a shell of its own: `cd web && pnpm start` and `FOO=1 pnpm start` run as
// written, and a single program still replaces that shell as the service's process
const RUN_APP_SERVER = `${WITH_PACKAGE_MANAGERS} && exec bash -c "$1"`;
// the build, run under `setsid` so it and everything it starts are one process group: $1 the preview's
// directory, where it leaves the group's id for `KILL_BUILD` and finds the env file it sources for the app's
// own variables; $2 the command, whole
const RUN_BUILD = `echo $$ >"$1/pid" && ${WITH_PACKAGE_MANAGERS} && set -a && . "$1/env" && set +a && exec bash -c "$2"`;
// TERM to the build's process group, KILL to what of it outlives 5 s; a group never recorded has nothing to end
const KILL_BUILD = `pid=$(cat "$1/pid" 2>/dev/null) || exit 0; case $pid in ''|*[!0-9]*) exit 0;; esac; [ "$pid" -gt 1 ] || exit 0; kill -TERM -- "-$pid" 2>/dev/null || exit 0; for _ in 1 2 3 4 5; do kill -0 -- "-$pid" 2>/dev/null || exit 0; sleep 1; done; kill -KILL -- "-$pid" 2>/dev/null; exit 0`;

/** One preview's build files in the sprite (`env`, `build.log`, `pid`): by its token's hash, so no other preview's teardown or late kill reaches them. */
const previewDir = (tokenHash: string) =>
  `/tmp/sky-preview-${tokenHash.slice(0, 16)}`;

const sha256Hex = (value: string) =>
  createHash("sha256").update(value).digest("hex");

type PreviewRow = typeof previews.$inferSelect;

/** What teardown needs of a preview: which one it is, and where it runs. */
type Running = Pick<PreviewRow, "envId" | "agentId" | "tokenHash"> & {
  spriteName: string;
};

const runningOf = (db: Db) =>
  db
    .select({
      envId: previews.envId,
      agentId: previews.agentId,
      tokenHash: previews.tokenHash,
      port: previews.port,
      state: previews.state,
      spriteName: environments.spriteName,
    })
    .from(previews)
    .innerJoin(environments, eq(previews.envId, environments.id));

const isGone = (err: unknown) =>
  (err instanceof APIError && err.statusCode === 404) ||
  (err instanceof Error && /not found/i.test(err.message));

// one start, stop or sweep at a time per environment: a sprite has one HTTP port
const chains = new Map<string, Promise<unknown>>();
function serialized<T>(
  envId: EnvironmentId,
  work: () => Promise<T>,
): Promise<T> {
  const run = (chains.get(envId) ?? Promise.resolve()).then(work, work);
  const tail = run.catch(() => {});
  chains.set(envId, tail);
  void tail.then(() => {
    if (chains.get(envId) === tail) chains.delete(envId);
  });
  return run;
}

// the build and start of each environment's preview that is still under way, in this process
type Job = {
  tokenHash: string;
  abort: AbortController;
  /** Settles once the job has stopped touching the sprite. */
  done: Promise<void>;
};
const jobs = new Map<EnvironmentId, Job>();

/** Stops the environment's job for this preview, if it has one, and waits until it has let go of the sprite. */
async function stopJob(envId: EnvironmentId, tokenHash: string) {
  const job = jobs.get(envId);
  if (job?.tokenHash !== tokenHash) return;
  job.abort.abort();
  await job.done;
}

/** Removes the preview's build files from the sprite; under `force`, a 404 (sprite or directory gone) counts as removed. */
function removeFiles(
  sprites: SpriteOps,
  name: string,
  tokenHash: string,
): Promise<void> {
  return removeSpritePath(sprites, name, previewDir(tokenHash), {
    op: "rm-preview-files",
  });
}

/**
 * The sprite's URL goes private first, so nothing is public a moment longer than it must be; then both
 * services go, then a build still running (its process group, which outlives its exec and this process),
 * then the build's files, whose env holds the app's secrets.
 */
async function takeDown(
  sprites: SpriteOps,
  { spriteName: name, tokenHash }: Pick<Running, "spriteName" | "tokenHash">,
): Promise<void> {
  await spriteCall(sprites, name, { op: "url-private" }, () =>
    clientFor(sprites, name).updateSprite(name, {
      urlSettings: { auth: "sprite" },
    }),
  ).catch((err: unknown) => {
    if (!isGone(err)) throw err;
  });
  // the app first: it was created needing the proxy, which then outlives it. The SDK's delete is the same
  // `DELETE …/services/{name}` on both generations, a 204, with a missing service a 404
  for (const service of [PREVIEW_APP_SERVICE, PREVIEW_PROXY_SERVICE]) {
    await spriteCall(sprites, name, { op: "service-delete" }, () =>
      clientFor(sprites, name).sprite(name).deleteService(service),
    ).catch((err: unknown) => {
      if (!isGone(err)) throw err;
    });
  }
  // before the files go: the group's id is in them
  await execInSprite(
    sprites,
    name,
    ["bash", "-c", KILL_BUILD, "bash", previewDir(tokenHash)],
    { op: "preview-build-kill" },
  ).catch((err: unknown) => {
    if (!isGone(err)) throw err;
  });
  await removeFiles(sprites, name, tokenHash);
}

/**
 * Ends a preview: its build or start is stopped, the sprite is taken down (see `takeDown`), then the token's row
 * goes, which is what makes the token dead to Sky. A sprite or service already gone counts as removed; anything
 * else throws and leaves the row, so a retry finishes it.
 */
async function endPreview(
  db: Db,
  sprites: SpriteOps,
  running: Running,
): Promise<void> {
  await stopJob(running.envId, running.tokenHash);
  await takeDown(sprites, running);
  db.delete(previews)
    .where(
      and(
        eq(previews.envId, running.envId),
        eq(previews.tokenHash, running.tokenHash),
      ),
    )
    .run();
}

export type StartResult =
  | { kind: "not_found" }
  | { kind: "archived" }
  | { kind: "not_ready" }
  | { kind: "no_worktree" }
  /** The worktree holds no lockfile to choose commands from, and a command wasn't given. */
  | { kind: "commands_needed"; missing: ("build" | "start")[] }
  | { kind: "port_busy"; port: number }
  /** Another principal's preview runs in the environment, and this one may not replace it. */
  | { kind: "preview_busy" }
  /** The running preview could not be ended, so this one was not started; its row stays for a retry. */
  | { kind: "replace_failed" }
  | { kind: "failed"; detail: string }
  | {
      kind: "started";
      preview: PresentedPreview & { link: string; replaced: AgentId | null };
    };

export type PresentedPreview = {
  agentId: AgentId;
  envId: EnvironmentId;
  port: number;
  /** The build command; null when there is none. */
  build: string | null;
  start: string;
  state: PreviewState;
  /** The redacted tail of the output of what failed, once `state` is `failed`. */
  detail: string | null;
  /** Whose a failed preview's failure is: `command` the user's build or start, `sprite` the sprite's; null unless `failed`. */
  failure: PreviewRow["failure"];
  startedAt: string;
  /** When the link stops working; on a `failed` preview, when the sweep removes it instead. */
  expiresAt: string;
};

const present = (row: PreviewRow): PresentedPreview => ({
  agentId: row.agentId,
  envId: row.envId,
  port: row.port,
  build: row.buildCmd,
  start: row.startCmd,
  state: row.state,
  detail: row.detail,
  failure: row.failure,
  startedAt: row.createdAt,
  expiresAt: row.expiresAt,
});

type Deps = {
  db: Db;
  config: Config;
  /** Redaction's registered values; its repo rule applies to the app's output too. */
  secrets: KnownSecrets;
  sprites: SpriteOps;
  ensureBundle: BundleInstaller;
  log: (line: string) => void;
  /** The build's bound; `BUILD_CAP_MS` unless a test shortens it. */
  buildCapMs?: number;
  /** How long the app has to listen once started; 2 minutes unless a test shortens it. */
  readyTimeoutMs?: number;
  /** How often the port is asked; 2 s unless a test shortens it. */
  readyPollMs?: number;
};

/** The user's own build or start command failed; its message is the output, redacted. */
class CommandFailed extends Error {}

/** A service's own words for how it did, when it ended within the watch: `undefined` while it runs. */
function failureOf(
  service: string,
  events: ServiceLogEvent[],
  known: readonly string[],
): string | undefined {
  const ended = events.find((e) => e.type === "exit" || e.type === "error");
  if (!ended) return undefined;
  const output = events
    .filter((e) => e.type === "stdout" || e.type === "stderr")
    .map((e) => e.data ?? "")
    .join("")
    .trim();
  const how =
    ended.type === "exit"
      ? `exited ${ended.exitCode ?? "?"} within ${WATCH} of starting`
      : `failed to start: ${ended.data ?? "no reason given"}`;
  const tail = output ? `: ${redactedTail(output, known)}` : "";
  return redact(`${service} ${how}${tail}`, known);
}

/** How many entries of a Sprites 1 service log the port wait asks for, from its end (the SDK's `lines`). */
const V1_LOG_READ_LINES = 200;
/**
 * The margin of a Sprites 1 service log read the sprite cut, in the read's own entries: its entries are
 * lines, so a multi-line secret the cut splits (a PEM key printed a line at a time) leaves its remaining
 * entries at the read's start, and the tail never starts before the end of this many. 160 covers a key
 * past `REDACTION_MARGIN` characters, and leaves the last 40 entries to show. Sprites 2 entries are raw
 * chunks of output, so a count of them sizes nothing; `redactedV2Tail` counts a v2 read's margin in
 * characters.
 */
const LOG_MARGIN_ENTRIES = 160;

/**
 * How output was cut before Sky read it, which sets where its margin ends: `bytes` for a log's tail that
 * `tail -c` kept on the sprite, whose margin is its first `REDACTION_MARGIN` bytes; or, for a Sprites 1
 * service log the sprite cut to its last entries, the offset in the output where the read's first
 * `LOG_MARGIN_ENTRIES` entries end, measured as the read was put together.
 */
export type PriorCut = "bytes" | { marginEnd: number };

/**
 * A Sprites 1 service log read's text, from its entries in the order the sprite sent them (each one's
 * output, which carries its own newlines, or `undefined` for an entry that isn't output, such as `started`
 * or `exit`), joined as they came; and, when the sprite cut the read, where its first `LOG_MARGIN_ENTRIES`
 * entries end in that text. Every entry counts toward the margin, as the sprite counts it toward the read,
 * and the end is recorded as the text is built rather than worked out from it afterwards.
 */
export function logRead(
  entries: readonly (string | undefined)[],
  cut: boolean,
): { text: string; priorCut?: PriorCut } {
  const parts: string[] = [];
  let length = 0;
  // where the first output past the margin's entries starts
  let marginEnd: number | undefined;
  for (const [i, entry] of entries.entries()) {
    if (entry === undefined) continue;
    if (i >= LOG_MARGIN_ENTRIES && marginEnd === undefined) marginEnd = length;
    parts.push(entry);
    length += entry.length;
  }
  return {
    text: parts.join(""),
    priorCut: cut ? { marginEnd: marginEnd ?? length } : undefined,
  };
}

/**
 * `pieces` as one text, redacted independently of how they are joined, and where offset `at` of their
 * separator-free join lands in it (as `redactAt` reports an offset).
 *
 * A Sprites 2 log entry may be a raw chunk that ends mid-line, or a line sent without its newline; at any
 * one boundary the two are the same characters. So the pieces are redacted three ways, each catching what
 * the others miss. `flat`, the pieces joined with nothing, matches a value or token a chunk boundary split.
 * The newline join matches a multi-line value sent a line at a time, and a token that starts an entry.
 * `lineless`, `flat` with every newline taken off, is searched only for the known values that hold a
 * newline, each with its own taken off: it matches such a value however its lines are cut into entries,
 * with empty entries between them or not.
 *
 * Every match becomes a span of `flat` (the newline join's through `toFlat`, `lineless`'s through `kept`),
 * and spans that overlap or touch merge, so whichever way a value matches, it is replaced. The text is
 * built from the merged spans: `[redacted]` for each, and, when `newlines` is set, a newline at each
 * boundary between pieces that no span covers.
 *
 * Four known shapes none of the three matches, so each can show a secret in the clear:
 * - a token that starts an entry and that a chunk boundary splits, in part or whole (SKY-348);
 * - a multi-line value with its lines out of order, or with another entry between them (interleaved stderr);
 * - a value whose line endings differ from the output's, CRLF against LF either way, since only `\n` is taken
 *   off;
 * - a single-line value with a newline written inside it (a `base64 -w` wrap), in a read that carries its
 *   own newlines.
 *
 * Any other change to a value's text, such as a prefix on each line or a re-encoding `redact` doesn't try (base64,
 * say), is past the three as well; this list is not exhaustive.
 */
function joinRedacted(
  pieces: readonly string[],
  known: readonly string[],
  newlines: boolean,
  at: number,
): { text: string; at: number } {
  const flat = pieces.join("");
  // where each boundary between pieces sits in `flat`
  const bounds: number[] = [];
  let offset = 0;
  for (const piece of pieces.slice(0, -1)) {
    offset += piece.length;
    bounds.push(offset);
  }
  // an offset of the newline join in `flat`: less the newlines before it, boundary k's at `bounds[k] + k`
  const toFlat = (index: number) => {
    let before = 0;
    while (before < bounds.length && (bounds[before] ?? 0) + before < index) {
      before += 1;
    }
    return index - before;
  };
  // `flat` with its newlines taken off, and where each of its characters sits in `flat`
  const kept: number[] = [];
  for (let i = 0; i < flat.length; i++) if (flat[i] !== "\n") kept.push(i);
  const lineless = kept.map((i) => flat[i]).join("");
  const bare: [number, number][] = [];
  for (const value of known) {
    const line = value.replaceAll("\n", "");
    if (line === value || line === "") continue;
    for (
      let i = lineless.indexOf(line);
      i >= 0;
      i = lineless.indexOf(line, i + 1)
    ) {
      // never undefined: `kept` has one entry per character of `lineless`, and `line` isn't empty
      bare.push([kept[i] ?? 0, (kept[i + line.length - 1] ?? 0) + 1]);
    }
  }
  const spans = [
    ...redactSpans(flat, known),
    ...redactSpans(pieces.join("\n"), known).map(
      ([start, end]): [number, number] => [toFlat(start), toFlat(end)],
    ),
    ...bare,
  ].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([...span]);
  }
  const parts: string[] = [];
  let length = 0;
  let landed: number | undefined;
  let pos = 0;
  let next = 0;
  let bound = 0;
  for (;;) {
    while (bound < bounds.length && (bounds[bound] ?? 0) < pos) bound += 1;
    if (bound < bounds.length && bounds[bound] === pos) {
      if (newlines) {
        parts.push("\n");
        length += 1;
      }
      while (bound < bounds.length && bounds[bound] === pos) bound += 1;
      continue;
    }
    if (pos === at && landed === undefined) landed = length;
    if (pos >= flat.length) break;
    const span = merged[next];
    if (span && span[0] === pos) {
      if (at > span[0] && at < span[1]) landed = length;
      parts.push(REDACTED);
      length += REDACTED.length;
      pos = span[1];
      next += 1;
      continue;
    }
    parts.push(flat[pos] ?? "");
    length += 1;
    pos += 1;
  }
  return { text: parts.join(""), at: landed ?? length };
}

/**
 * The last `OUTPUT_TAIL` characters of a Sprites 2 service log read, redacted, from its entries as
 * `v2ServiceLogs` returns them. As `redactedTail` does, it takes a window of the read's last `OUTPUT_TAIL +
 * REDACTION_MARGIN` characters, after its leading and trailing whitespace, and keeps a margin at the
 * window's front when its head may hold a fragment: the read's `cut`, or the window's own cut. The margin
 * is the window's first `REDACTION_MARGIN` characters, the entries being chunks; its end is mapped through
 * the redaction, and the tail starts there or `OUTPUT_TAIL` from the end, whichever is later.
 *
 * Redaction doesn't depend on how the entries are joined (see `joinRedacted`). Shown, the entries are
 * joined as they came when any of them holds a newline, since the stream then carries its own and an entry
 * may end mid-line; when none holds one they are taken for lines sent without their newline, and a newline
 * goes between them, except across a redacted span. That reading can be wrong either way: in a read that
 * carries newlines, lines sent without theirs run together; in one that carries none, a line written in
 * pieces shows a break inside it. Neither way shows a known value that `joinRedacted` matches. The known
 * shapes it doesn't match, listed there, show in the clear whichever way the read is shown, except the wrapped
 * single-line value: it needs a newline inside an entry, so it shows only when the entries are joined as
 * they came.
 */
export function redactedV2Tail(
  read: { entries: readonly string[]; cut: boolean },
  known: readonly string[],
): string {
  const joined = read.entries.join("");
  const start0 = joined.length - joined.trimStart().length;
  const end = joined.trimEnd().length;
  if (end <= start0) return "";
  const start = Math.max(start0, end - (OUTPUT_TAIL + REDACTION_MARGIN));
  const margin =
    read.cut || start > start0 ? Math.min(REDACTION_MARGIN, end - start) : 0;
  // each entry's part of the window, if it has one
  const pieces: string[] = [];
  let offset = 0;
  for (const entry of read.entries) {
    const from = Math.max(start, offset);
    const to = Math.min(end, offset + entry.length);
    if (to > from) {
      pieces.push(joined.slice(from, to));
    }
    offset += entry.length;
  }
  const newlines = !read.entries.some((entry) => entry.includes("\n"));
  const { text, at } = joinRedacted(pieces, known, newlines, margin);
  return text.slice(Math.max(text.length - OUTPUT_TAIL, at));
}

// the length of the shortest prefix of `text` holding at least `bytes` bytes of UTF-8, or all of it
function charsCoveringBytes(text: string, bytes: number): number {
  let at = 0;
  let count = 0;
  for (const ch of text) {
    if (count >= bytes) break;
    const cp = ch.codePointAt(0) ?? 0;
    count += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    at += ch.length;
  }
  return at;
}

/**
 * The last `OUTPUT_TAIL` characters of `output`, taken after it is redacted: a raw cut can split a secret,
 * and the fragment it leaves no longer matches `known`. Only a window of the last `OUTPUT_TAIL +
 * REDACTION_MARGIN` characters is redacted, so a whole service log never holds the event loop.
 *
 * When the output was cut, a secret the cut split leaves its fragment in a margin at the front, and the
 * tail must not start before the margin's end. When the window cut it, the margin is the window's first
 * `REDACTION_MARGIN` characters. When it was cut before Sky read it (`priorCut`), the margin is counted in
 * that cut's own unit: the characters that hold the first `REDACTION_MARGIN` bytes after the output's
 * leading whitespace, or the read's first `LOG_MARGIN_ENTRIES` entries, where the read measured them. (A
 * Sprites 2 log read, whose margin is in characters, goes through `redactedV2Tail`.)
 * Redaction moves that end: secrets inside the margin shrink it, or grow it when a value is shorter
 * than `[redacted]`. Secrets after the margin shrink the window, which can pull a tail taken from the end
 * back into the margin. So the window is redacted once, the margin's end is mapped through that same
 * redaction, and the tail starts at that end or `OUTPUT_TAIL` from the end, whichever is later. A secret
 * that crosses the margin's end becomes one `[redacted]`, which the tail keeps.
 */
export const redactedTail = (
  output: string,
  known: readonly string[],
  priorCut?: PriorCut,
) => {
  const text = output.trim();
  const window = text.slice(-(OUTPUT_TAIL + REDACTION_MARGIN));
  const dropped = text.length - window.length;
  // where the prior cut's margin ends in `text`, which starts after `output`'s leading whitespace
  const leading = output.length - output.trimStart().length;
  const priorEnd =
    priorCut === "bytes"
      ? charsCoveringBytes(text, REDACTION_MARGIN)
      : priorCut
        ? Math.max(0, priorCut.marginEnd - leading)
        : 0;
  const margin = Math.min(
    window.length,
    Math.max(dropped > 0 ? REDACTION_MARGIN : 0, priorEnd - dropped),
  );
  const { text: redacted, at: marginEnd } = redactAt(window, known, margin);
  return redacted.slice(Math.max(redacted.length - OUTPUT_TAIL, marginEnd));
};

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/** `work`'s result, or `undefined` once `signal` aborts first; `work` is left to settle on its own. */
function unlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.resolve(undefined);
  }
  return new Promise<T | undefined>((resolve, reject) => {
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
    work.then(resolve, reject);
  });
}

export function createPreviews({
  db,
  config,
  secrets: knownSecrets,
  sprites,
  ensureBundle,
  log,
  buildCapMs = BUILD_CAP_MS,
  readyTimeoutMs = READY_TIMEOUT_MS,
  readyPollMs = READY_POLL_MS,
}: Deps) {
  /** Logs `line`, an error's text included, redacted by the server's secrets and `known`. */
  const logRedacted = (line: string, known: readonly string[] = []) =>
    log(redact(line, [...knownSecrets.values(), ...known]));

  /** The agent and its env, when `principal` may act on it. */
  const find = (agentId: AgentId, principal: Principal) => {
    const found = db
      .select({
        agent: agents,
        envStatus: environments.status,
        spriteName: environments.spriteName,
        base: environments.base,
      })
      .from(agents)
      .innerJoin(environments, eq(agents.envId, environments.id))
      .where(and(eq(agents.id, agentId), ownAgents(principal)))
      .get();
    return found && canUseEnv(principal, found.agent.envId) ? found : undefined;
  };

  /**
   * Creates a service and watches it for `WATCH`; throws with the service's own output when it dies in that time.
   * `request` holds the body for each Sprites generation, and the sprite's generation picks which one is sent.
   */
  async function createService(
    spriteName: string,
    service: string,
    request: { v1: ServiceRequest; v2: V2ServiceDefinition },
    known: readonly string[],
  ): Promise<void> {
    if (spriteVersionOf(spriteName) === "v2") {
      return createV2Service(spriteName, service, request.v2, known);
    }
    const events = await spriteCall(
      sprites,
      spriteName,
      { op: "service-create", known },
      async () => {
        const stream = await clientFor(sprites, spriteName)
          .sprite(spriteName)
          .createService(service, request.v1, WATCH);
        const seen: ServiceLogEvent[] = [];
        for await (const event of stream) seen.push(event);
        return seen;
      },
    );
    const failure = failureOf(service, events, known);
    if (!failure) return;
    // only the app's own exit is the user's command; a proxy that dies, or a service the sprite can't spawn,
    // is the sprite's
    const exited = events.some((e) => e.type === "exit");
    throw service === PREVIEW_APP_SERVICE && exited
      ? new CommandFailed(failure)
      : new Error(failure);
  }

  /**
   * `createService` on Sprites 2, whose create streams back the sprite and none of the service's output or
   * exit: the service is asked for after `WATCH`, and one no longer running then fails the start with its
   * `runtime.error` and the tail of its log.
   */
  async function createV2Service(
    spriteName: string,
    service: string,
    definition: V2ServiceDefinition,
    known: readonly string[],
  ): Promise<void> {
    const runtime = await spriteCall(
      sprites,
      spriteName,
      { op: "service-create", known, timeoutMs: sprites.timeoutMs + WATCH_MS },
      async (signal) => {
        await putV2Service(
          sprites,
          spriteName,
          service,
          definition,
          signal,
          known,
        );
        await sleep(WATCH_MS, signal);
        return v2ServiceRuntime(sprites, spriteName, service, signal, known);
      },
    );
    const status = v2ServiceStatus(runtime, known);
    // `unknown` is a runtime `v2ServiceStatus` can't read; the wait for the app's port still fails an app
    // that never listens
    if (["running", "starting", "unknown"].includes(status)) return;
    const read = await spriteCall(
      sprites,
      spriteName,
      { op: "service-logs", known },
      (signal) => v2ServiceLogs(sprites, spriteName, service, signal, known),
    ).catch(() => ({ entries: [], cut: false }));
    // redacted before it is cut, so a secret across the cut leaves no fragment
    const reason =
      typeof runtime?.error === "string" && runtime.error
        ? ` (${cut(redact(runtime.error, known), V2_ERROR_MAX)})`
        : "";
    // a cut read can be all margin, and then shows nothing, not an empty tail after a colon
    const shown = redactedV2Tail(read, known);
    const tail = shown ? `: ${shown}` : "";
    const failure = redact(
      `${service} ${status === "missing" ? "was gone" : `was ${status}`} within ${WATCH} of starting${reason}${tail}`,
      known,
    );
    // as on v1, only the app's own end is the user's command; a proxy that ends, or a service the sprite
    // dropped, is the sprite's
    throw service === PREVIEW_APP_SERVICE && status !== "missing"
      ? new CommandFailed(failure)
      : new Error(failure);
  }

  /**
   * What the app's commands get, build and server alike: the environment's secrets and its profile's session
   * variables, in a production environment, never a Claude credential or one of Sky's tokens. `secretValues` are
   * the secrets alone, less the plain ones and repo words, what output is redacted by: the session variables are
   * switches and `PORT` a number the output must keep.
   */
  function appEnv(envId: EnvironmentId, base: string | null, port: number) {
    const profile = base ? config.baseProfiles[base] : undefined;
    const secrets = new Map(
      openEnvSecrets(db, config.secretEncryptionKey, envId),
    );
    // reserved names are the runner's own (the Claude credential, the agent token, PATH…): never passed on
    // and neither is the GitHub connector, which the gateway honors on its id alone: the build and the
    // server run the agent's branch, which may be code no one has reviewed
    for (const name of [...secrets.keys()]) {
      if (
        isReservedName(name) ||
        CONNECTOR_NAMES.has(name) ||
        hasConnectorSecret(db, envId, name)
      ) {
        secrets.delete(name);
      }
    }
    return {
      env: {
        ...Object.fromEntries(secrets),
        ...(profile?.sessionEnv ?? {}),
        PORT: String(port),
        NODE_ENV: "production",
      },
      secretValues: [
        ...redactableSecrets(
          db,
          knownSecrets,
          envId,
          secrets,
          config.baseProfiles,
        ).values(),
      ],
    };
  }

  /** `port_busy` or `failed` when the port check refuses `port`; `undefined` when nothing listens on it. */
  async function refusedPort(
    spriteName: string,
    port: number,
  ): Promise<StartResult | undefined> {
    const held = await execInSprite(
      sprites,
      spriteName,
      ["sh", "-c", PORT_HELD, "sh", String(port)],
      { op: "preview-port" },
    );
    if (held.exitCode === HELD) return { kind: "port_busy", port };
    if (held.exitCode !== 0) {
      return {
        kind: "failed",
        detail: `checking port ${port} on the sprite exited ${held.exitCode}`,
      };
    }
    return undefined;
  }

  /** Whether `principal` may end the preview of `agentId`: the admin key may, a `runs` key only one on an agent it started. */
  function mayReplace(principal: Principal, agentId: AgentId): boolean {
    if (principal.role === "admin") return true;
    const owner = db
      .select({ ownerKeyId: agents.ownerKeyId })
      .from(agents)
      .where(eq(agents.id, agentId))
      .get()?.ownerKeyId;
    return owner === principal.keyId;
  }

  /** The commands to run: those given, the rest from the worktree's lockfile; the names still missing when it has none. */
  async function commandsFor(
    spriteName: string,
    worktree: string,
    input: PreviewStart,
  ): Promise<
    | { build: string | null; start: string }
    | { missing: ("build" | "start")[] }
    | { failed: string }
  > {
    let found: (typeof MANAGERS)[keyof typeof MANAGERS] | undefined;
    if (input.build === undefined || input.start === undefined) {
      const out = await execInSprite(
        sprites,
        spriteName,
        ["sh", "-c", LOCKFILES],
        { op: "preview-lockfile", cwd: worktree },
      );
      if (out.exitCode !== 0) {
        found = MANAGERS[out.exitCode as keyof typeof MANAGERS];
        if (!found) {
          return {
            failed: `looking for the worktree's lockfile exited ${out.exitCode}`,
          };
        }
      }
    }
    const missing: ("build" | "start")[] = [];
    if (input.build === undefined && !found) missing.push("build");
    if (input.start === undefined && !found) missing.push("start");
    if (missing.length > 0) return { missing };
    const build = input.build ?? found?.build ?? null;
    return {
      build: build === PREVIEW_BUILD_NONE ? null : build,
      start: input.start ?? (found?.start as string),
    };
  }

  /** Writes a row's new state; `false` when the row is no longer this preview's (it was stopped or replaced). */
  function setState(
    envId: EnvironmentId,
    tokenHash: string,
    set: Partial<typeof previews.$inferInsert>,
  ): boolean {
    return (
      db
        .update(previews)
        .set(set)
        .where(
          and(eq(previews.envId, envId), eq(previews.tokenHash, tokenHash)),
        )
        .run().changes > 0
    );
  }

  type Start = {
    agentId: AgentId;
    envId: EnvironmentId;
    spriteName: string;
    tokenHash: string;
    worktree: string;
    port: number;
    build: string | null;
    start: string;
    env: Record<string, string>;
    /** Every value the output must not carry. */
    known: string[];
    /** When the link stops working. */
    expiresAt: string;
    signal: AbortSignal;
  };

  /** The one-off production build, in the worktree, with the app's own env; throws `CommandFailed` with its output tail when it fails or runs past its cap. */
  async function build(s: Start & { build: string }): Promise<void> {
    // a throw or a stop from here on ends in `takeDown`, which ends the build and removes these files
    const dir = previewDir(s.tokenHash);
    await writeSpriteFile(
      sprites,
      s.spriteName,
      `${dir}/env`,
      envFile(Object.entries(s.env)),
      { op: "write-preview-env", mode: 0o600, known: s.known },
    );
    if (s.signal.aborted) return;
    let out: { exitCode: number; tail: string; cut: boolean } | undefined;
    try {
      out = await unlessAborted(
        execLogged(
          sprites,
          s.spriteName,
          ["setsid", "-w", "bash", "-c", RUN_BUILD, "bash", dir, s.build],
          {
            op: "preview-build",
            cwd: s.worktree,
            log: `${dir}/build.log`,
            // redacted, then cut to its last OUTPUT_TAIL, below
            tailBytes: OUTPUT_TAIL + REDACTION_MARGIN,
            timeoutMs: buildCapMs,
            known: s.known,
            // a stop drops the exec's connection, as the cap does
            signal: s.signal,
          },
        ),
        s.signal,
      );
    } catch (err) {
      if (!(err instanceof SpriteTimeoutError)) throw err;
      throw new CommandFailed(
        `the build ran past its ${buildCapMs % 60_000 === 0 ? `${buildCapMs / 60_000}-minute` : `${Math.round(buildCapMs / 1000)}-second`} limit and was stopped`,
      );
    }
    if (out === undefined) return;
    if (out.exitCode !== 0) {
      const tail = redactedTail(
        out.tail,
        s.known,
        out.cut ? "bytes" : undefined,
      );
      throw new CommandFailed(
        `the build exited ${out.exitCode}${tail ? `: ${tail}` : ""}`,
      );
    }
    // the env holds the secrets, and the build is over; what this misses, the preview's teardown removes
    await removeFiles(sprites, s.spriteName, s.tokenHash).catch(() => {});
  }

  /** The tail of the app service's output, redacted; empty when it can't be read. */
  async function appOutput(s: Start): Promise<string> {
    return spriteCall(
      sprites,
      s.spriteName,
      { op: "service-logs", known: s.known },
      async (signal) => {
        // the SDK's log reader takes Sprites 1's events (`stdout`, `stderr`); Sprites 2 sends `log` entries
        if (spriteVersionOf(s.spriteName) === "v2") {
          return redactedV2Tail(
            await v2ServiceLogs(
              sprites,
              s.spriteName,
              PREVIEW_APP_SERVICE,
              signal,
              s.known,
            ),
            s.known,
          );
        }
        const stream = await clientFor(sprites, s.spriteName)
          .sprite(s.spriteName)
          .getServiceLogs(PREVIEW_APP_SERVICE, { lines: V1_LOG_READ_LINES });
        // every entry the sprite sent, output or not, as it counts them toward the `lines` it was asked for:
        // a read that holds all it asked for may have been cut
        const entries: (string | undefined)[] = [];
        for await (const event of stream) {
          entries.push(
            event.type === "stdout" || event.type === "stderr"
              ? (event.data ?? "")
              : undefined,
          );
        }
        const { text, priorCut } = logRead(
          entries,
          entries.length >= V1_LOG_READ_LINES,
        );
        return redactedTail(text, s.known, priorCut);
      },
    ).catch(() => "");
  }

  /** Polls until the app listens on its port; throws `CommandFailed` with its output when it doesn't in time. */
  async function awaitListening(s: Start): Promise<void> {
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      if (s.signal.aborted) return;
      const held = await execInSprite(
        sprites,
        s.spriteName,
        ["sh", "-c", PORT_HELD, "sh", String(s.port)],
        { op: "preview-ready" },
      );
      if (held.exitCode === HELD) return;
      if (held.exitCode !== 0) {
        throw new Error(
          `checking port ${s.port} on the sprite exited ${held.exitCode}`,
        );
      }
      if (Date.now() >= deadline) {
        const output = await appOutput(s);
        throw new CommandFailed(
          `the app didn't listen on port ${s.port} within ${readyTimeoutMs / 1000}s of starting${output ? `: ${output}` : ""}`,
        );
      }
      await sleep(readyPollMs, s.signal);
    }
  }

  /**
   * Everything after the answer: the build, the app's service, the wait for its port. A failure takes the
   * sprite down again and leaves the row `failed` with why; one that is the job being stopped leaves the row to
   * whatever stopped it.
   */
  async function finish(s: Start): Promise<void> {
    try {
      if (s.build !== null) await build({ ...s, build: s.build });
      if (s.signal.aborted) return;
      if (!setState(s.envId, s.tokenHash, { state: "starting" })) return;
      await createService(
        s.spriteName,
        PREVIEW_APP_SERVICE,
        {
          v1: {
            cmd: "bash",
            args: ["-c", RUN_APP_SERVER, "bash", s.start],
            dir: s.worktree,
            env: s.env,
            needs: [PREVIEW_PROXY_SERVICE],
          },
          // a process and no endpoint, as on v1: the app is reached only through the proxy
          v2: {
            process: {
              argv: ["bash", "-c", RUN_APP_SERVER, "bash", s.start],
              cwd: s.worktree,
              env: s.env,
            },
            needs: [PREVIEW_PROXY_SERVICE],
          },
        },
        s.known,
      );
      if (s.signal.aborted) return;
      await awaitListening(s);
      if (s.signal.aborted) return;
      setState(s.envId, s.tokenHash, {
        state: "ready",
        expiresAt: s.expiresAt,
      });
    } catch (err) {
      if (s.signal.aborted) return;
      const detail = cut(
        redact(err instanceof Error ? err.message : String(err), s.known),
        2000,
      );
      const failure = err instanceof CommandFailed ? "command" : "sprite";
      log(`the preview of ${s.agentId} failed (${failure}): ${detail}`);
      // taken down first, so nothing stays public; a failed teardown is the sweep's to retry once the row expires
      await takeDown(sprites, s).catch((downErr: unknown) => {
        logRedacted(
          `taking down the failed preview of ${s.agentId} failed: ${downErr}`,
          s.known,
        );
      });
      setState(s.envId, s.tokenHash, {
        state: "failed",
        failure,
        detail,
        expiresAt: new Date(Date.now() + FAILED_KEEP_MS).toISOString(),
      });
    }
  }

  return {
    /**
     * Starts the agent's preview and answers as soon as the link works: the token proxy is up and the sprite's
     * URL public, showing a page that says it is building. The production build, the app's service and the
     * wait for its port go on in the background, `state` following them. Replaces the env's running preview,
     * whichever agent's it is.
     */
    async start(
      agentId: AgentId,
      principal: Principal,
      input: PreviewStart,
    ): Promise<StartResult> {
      const found = find(agentId, principal);
      if (!found) return { kind: "not_found" };
      if (found.agent.archivedAt) return { kind: "archived" };
      if (found.envStatus !== "ready") return { kind: "not_ready" };
      const { agent, spriteName } = found;
      return serialized(agent.envId, async (): Promise<StartResult> => {
        const current = runningOf(db)
          .where(eq(previews.envId, agent.envId))
          .get();
        // a key replaces its own previews and the admin key anyone's; a failed one runs nothing, so it is
        // anyone's to replace. All before anything reaches the sprite
        if (
          current &&
          current.state !== "failed" &&
          !mayReplace(principal, current.agentId)
        ) {
          return { kind: "preview_busy" };
        }
        const worktree = `${WORKTREES_DIR}/${agentId}`;
        const there = await execInSprite(
          sprites,
          spriteName,
          ["test", "-d", worktree],
          { op: "preview-worktree", cwd: REPO_DIR },
        );
        if (there.exitCode !== 0) return { kind: "no_worktree" };
        const commands = await commandsFor(spriteName, worktree, input);
        if ("failed" in commands) {
          return { kind: "failed", detail: commands.failed };
        }
        if ("missing" in commands) {
          return { kind: "commands_needed", missing: commands.missing };
        }
        // every refusal that doesn't hinge on the running preview's own services comes before it is ended
        const url = (
          await spriteCall(sprites, spriteName, { op: "get-url" }, () =>
            clientFor(sprites, spriteName).getSprite(spriteName),
          )
        ).url;
        if (!url) {
          return {
            kind: "failed",
            detail: "the sprite has no URL to preview on",
          };
        }
        const appPortCheckedFirst =
          current !== undefined && current.port !== input.port;
        if (appPortCheckedFirst) {
          const refused = await refusedPort(spriteName, input.port);
          if (refused) return refused;
        }
        if (current) {
          try {
            await endPreview(db, sprites, current);
          } catch (err) {
            logRedacted(
              `ending the preview of ${current.agentId} to start ${agentId}'s failed: ${err}`,
            );
            return { kind: "replace_failed" };
          }
        }
        // a running preview's proxy holds 8080, and its app the app's port when this one asks for the same:
        // checked once its services are gone, so neither is counted
        const afterTeardown = appPortCheckedFirst
          ? [PREVIEW_PROXY_PORT]
          : [PREVIEW_PROXY_PORT, input.port];
        for (const port of afterTeardown) {
          const refused = await refusedPort(spriteName, port);
          if (refused) return refused;
        }
        const token = randomBytes(32).toString("base64url");
        const tokenHash = sha256Hex(token);
        const expiresAt = new Date(
          Date.now() + input.ttlSeconds * 1000,
        ).toISOString();
        // the row first, and with only minutes to live until the start succeeds: a start that dies midway,
        // and then can't clean up after itself, leaves a row the sweep ends soon rather than at the full TTL
        const row = db
          .insert(previews)
          .values({
            envId: agent.envId,
            agentId,
            port: input.port,
            buildCmd: commands.build,
            startCmd: commands.start,
            state: commands.build === null ? "starting" : "building",
            tokenHash,
            expiresAt: new Date(
              Math.min(
                Date.parse(expiresAt),
                Date.now() + buildCapMs + START_GRACE_MS,
              ),
            ).toISOString(),
          })
          .returning()
          .get();
        const { env, secretValues } = appEnv(
          agent.envId,
          found.base,
          input.port,
        );
        const known = [...secretValues, token];
        try {
          await ensureBundle(spriteName, `preview-${agentId}`);
          // the proxy and the public URL first: the link works from now on, showing a page that says the
          // preview is building, and the proxy holds 8080 before the app opens a port of its own (a
          // sprite's URL goes to 8080, or else to the first HTTP port opened)
          const proxyScript = `${WITH_PACKAGE_MANAGERS} && exec node ${RUNNER} preview-proxy`;
          const proxyEnv = {
            PREVIEW_TOKEN_HASH: tokenHash,
            PREVIEW_UPSTREAM_PORT: String(input.port),
            PREVIEW_EXPIRES_AT: expiresAt,
            PREVIEW_LISTEN_PORT: String(PREVIEW_PROXY_PORT),
          };
          await createService(
            spriteName,
            PREVIEW_PROXY_SERVICE,
            {
              v1: {
                cmd: "bash",
                args: ["-c", proxyScript],
                env: proxyEnv,
                httpPort: PREVIEW_PROXY_PORT,
              },
              // a process and no endpoint: every Sprites 2 sprite has a built-in `http` service on 8080 that
              // serves its URL, which can't be deleted, so the proxy listens on 8080 behind it rather than
              // claiming the port as a second endpoint
              v2: {
                process: { argv: ["bash", "-c", proxyScript], env: proxyEnv },
              },
            },
            known,
          );
          // `url_settings.auth` is the built-in `http` service's auth on Sprites 2, the URL's on Sprites 1: the
          // same call on both
          await spriteCall(sprites, spriteName, { op: "url-public" }, () =>
            clientFor(sprites, spriteName).updateSprite(spriteName, {
              urlSettings: { auth: "public" },
            }),
          );
        } catch (err) {
          const detail = redact(
            err instanceof Error ? err.message : String(err),
            known,
          );
          log(`starting the preview of ${agentId} failed: ${detail}`);
          await endPreview(db, sprites, {
            envId: agent.envId,
            agentId,
            tokenHash,
            spriteName,
          }).catch((endErr: unknown) => {
            logRedacted(
              `ending the failed preview of ${agentId} failed: ${endErr}`,
              known,
            );
          });
          return { kind: "failed", detail: cut(detail, 2000) };
        }
        const abort = new AbortController();
        const job: Job = {
          tokenHash,
          abort,
          done: finish({
            agentId,
            envId: agent.envId,
            spriteName,
            tokenHash,
            worktree,
            port: input.port,
            build: commands.build,
            start: commands.start,
            env,
            known,
            expiresAt,
            signal: abort.signal,
          }).catch((err: unknown) => {
            logRedacted(`the preview job of ${agentId} failed: ${err}`, known);
          }),
        };
        jobs.set(agent.envId, job);
        void job.done.then(() => {
          if (jobs.get(agent.envId) === job) jobs.delete(agent.envId);
        });
        return {
          kind: "started",
          preview: {
            ...present(row),
            // the TTL counts from this request, whatever the build takes
            expiresAt,
            link: `${url.replace(/\/+$/, "")}${PREVIEW_LINK_PATH}?t=${token}`,
            replaced:
              current &&
              current.state !== "failed" &&
              current.agentId !== agentId
                ? current.agentId
                : null,
          },
        };
      });
    },

    /** Ends the agent's preview and returns it; `null` when it had none, `undefined` when `principal` may not act on the agent. */
    async stop(
      agentId: AgentId,
      principal: Principal,
    ): Promise<PresentedPreview | null | undefined> {
      const found = find(agentId, principal);
      if (!found) return undefined;
      return serialized(found.agent.envId, async () => {
        const row = db
          .select()
          .from(previews)
          .where(
            and(
              eq(previews.envId, found.agent.envId),
              eq(previews.agentId, agentId),
            ),
          )
          .get();
        if (!row) return null;
        await endPreview(db, sprites, { ...row, spriteName: found.spriteName });
        return present(row);
      });
    },

    /**
     * The agent's preview, its state included, with how its two services are doing; `null` when it has none,
     * `undefined` for an agent `principal` may not see.
     */
    async state(agentId: AgentId, principal: Principal) {
      const found = find(agentId, principal);
      if (!found) return undefined;
      const row = db
        .select()
        .from(previews)
        .where(
          and(
            eq(previews.envId, found.agent.envId),
            eq(previews.agentId, agentId),
          ),
        )
        .get();
      if (!row) return null;
      // a service read's error can echo its definition, whose env holds the environment's secrets
      const known = appEnv(
        found.agent.envId,
        found.base,
        row.port,
      ).secretValues;
      // Sprites 2's list carries no runtime, so there each service is read on its own
      const services = await spriteCall(
        sprites,
        found.spriteName,
        { op: "services-list", known },
        async (signal) => {
          if (spriteVersionOf(found.spriteName) === "v2") {
            const [app, proxy] = await Promise.all(
              [PREVIEW_APP_SERVICE, PREVIEW_PROXY_SERVICE].map(
                async (service) =>
                  v2ServiceStatus(
                    await v2ServiceRuntime(
                      sprites,
                      found.spriteName,
                      service,
                      signal,
                      known,
                    ),
                    known,
                  ),
              ),
            );
            return { app: app as string, proxy: proxy as string };
          }
          const listed = await clientFor(sprites, found.spriteName)
            .sprite(found.spriteName)
            .listServices();
          const status = (name: string) =>
            listed.find((s) => s.name === name)?.state?.status ?? "missing";
          return {
            app: status(PREVIEW_APP_SERVICE),
            proxy: status(PREVIEW_PROXY_SERVICE),
          };
        },
      ).catch((err: unknown) => {
        // the SDK's v1 list error quotes the whole reply; `spriteCall` redacts its own log line, not this one
        log(
          redact(
            `listing the services of ${found.spriteName} failed: ${err}`,
            known,
          ),
        );
        return undefined;
      });
      return { ...present(row), services };
    },

    /** Ends the preview of an agent (archive), or the environment's, whichever agent's (delete). Throws when it can't. */
    stopForAgent(agentId: AgentId, envId: EnvironmentId): Promise<void> {
      return serialized(envId, async () => {
        const row = runningOf(db).where(eq(previews.agentId, agentId)).get();
        if (row) await endPreview(db, sprites, row);
      });
    },
    stopForEnv(envId: EnvironmentId): Promise<void> {
      return serialized(envId, async () => {
        const row = runningOf(db).where(eq(previews.envId, envId)).get();
        if (row) await endPreview(db, sprites, row);
      });
    },
  };
}

export type Previews = ReturnType<typeof createPreviews>;

/**
 * Fails the previews a previous process left building or starting: their job died with it. They expire at
 * once, so the first sweep takes their services down.
 */
export function failInterruptedPreviews(
  db: Db,
  now: Date = new Date(),
): number {
  return db
    .update(previews)
    .set({
      state: "failed",
      failure: "sprite",
      detail:
        "interrupted: the API restarted during the start; start the preview again",
      expiresAt: now.toISOString(),
    })
    .where(inArray(previews.state, ["building", "starting"]))
    .run().changes;
}

/**
 * Ends every preview past its expiry: a ready one at its TTL, a failed one once it has been readable long
 * enough, one that never got ready past its start deadline. Each failure is logged and left for the next
 * sweep, since the row stays until its services are gone; the proxy stops honouring the token at its expiry
 * regardless.
 */
export async function sweepExpiredPreviews(
  db: Db,
  sprites: SpriteOps,
  log: (line: string) => void,
  now: Date = new Date(),
): Promise<number> {
  const due = runningOf(db)
    .where(lte(previews.expiresAt, now.toISOString()))
    .all();
  let ended = 0;
  await Promise.all(
    due.map((row) =>
      serialized(row.envId, async () => {
        try {
          // a start that ran while this waited replaced the preview: its services are not this row's to end
          const still = runningOf(db)
            .where(
              and(
                eq(previews.envId, row.envId),
                eq(previews.tokenHash, row.tokenHash),
              ),
            )
            .get();
          if (!still) return;
          await endPreview(db, sprites, still);
          ended += 1;
          log(`preview of ${row.agentId} ended: its TTL passed`);
        } catch (err) {
          log(
            redact(
              `ending the expired preview of ${row.agentId} failed: ${err}`,
              [...sprites.secrets.values()],
            ),
          );
        }
      }),
    ),
  );
  return ended;
}
