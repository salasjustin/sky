import { createHash, randomUUID } from "node:crypto";
import {
  APIError,
  ExecError,
  FilesystemError,
  type SpritesClient,
} from "@fly/sprites";
import type { SpritesVersion } from "@sky/shared";
import type { Leases } from "./leases.js";
import { cut, type KnownSecrets, REDACTION_MARGIN, redact } from "./redact.js";
import type { SpriteHealth } from "./sprite-health.js";

/**
 * The one sprite an environment owns. Hashed because the API rejects names outside lowercase
 * letters, digits and hyphens, and env ids carry uppercase and an underscore.
 */
export const spriteNameFor = (envId: string) => spriteNameIn("v1", envId);

/** The sprite an environment owns on the given Sprites generation; `v2` names carry `V2_NAME_PREFIX`. */
export const spriteNameIn = (version: SpritesVersion, envId: string) =>
  `${version === "v2" ? V2_NAME_PREFIX : "sky-"}${createHash("sha256").update(envId).digest("hex").slice(0, 24)}`;

// a Sprites 2 sprite carries its generation in its name, so every call that holds only a name
// (a probe, a sweep, a signal) reaches the right API without a database lookup
// `sky-v2-`, not `sky2-`: the org's GitHub connector policy matches the `sky-` prefix, and a v1 name is
// `sky-` and 24 hex digits, which a `v` never starts, so the two are never mistaken
const V2_NAME_PREFIX = "sky-v2-";

/** Which Sprites generation hosts the sprite called `name`. */
export const spriteVersionOf = (name: string): SpritesVersion =>
  name.startsWith(V2_NAME_PREFIX) ? "v2" : "v1";

/** Why a v2 environment can't be created or reached on a server with no beta key. */
export const NO_BETA_TOKEN =
  "this server has no SPRITES_TOKEN_BETA, so it can't create or reach Sprites 2 environments; set the secret and redeploy, or create the environment with sprites: v1";

/** The Sprites client, with what every call through `spriteCall` logs to and is bounded by. */
export type SpriteOps = {
  client: SpritesClient;
  /** The Sprites 2 beta org's client; absent when the server has no beta key. */
  betaClient?: SpritesClient;
  log: (line: string) => void;
  secrets: KnownSecrets;
  /** The bound on a call that should answer promptly: a file write, a check, a short command. */
  timeoutMs: number;
  /** The bound on clone, installs, the setup script, the store steps, checkpoint and a Sprites 2 create. */
  longTimeoutMs: number;
  /**
   * Called with the sprite's name when an exec on it exits 137 (SIGKILL): something on the sprite is
   * being killed, most often for memory. Not awaited, and its failure never reaches the exec's caller.
   */
  onExecKilled?: (spriteName: string) => void;
  /**
   * Told how each exec, file write and session start on a sprite went, to mark an environment whose
   * sprite stopped answering, and clear it when one does.
   */
  health?: SpriteHealth;
  /** Holds each v2 sprite that has a run working with a renewed keep-awake lease; absent, a hold is one plain lease. */
  leases?: Leases;
};

export const SPRITES_TIMEOUT_MS = 60_000;

/** The client for the Sprites generation that hosts `name`; a v2 sprite on a server without a beta key throws `NO_BETA_TOKEN`. */
export function clientFor(ops: SpriteOps, name: string): SpritesClient {
  if (spriteVersionOf(name) === "v1") return ops.client;
  if (!ops.betaClient) throw new Error(NO_BETA_TOKEN);
  return ops.betaClient;
}

export type CallOptions = {
  /** A fixed short name for the log and a timeout's error; never argv or a user's script. */
  op: string;
  /** `ops.timeoutMs` when absent. */
  timeoutMs?: number;
  /** Values the caller holds, scrubbed from the log alongside `ops.secrets`. */
  known?: readonly string[];
};

export class SpriteTimeoutError extends Error {}

const formatBound = (ms: number) =>
  ms % 60_000 === 0
    ? `${ms / 60_000} min`
    : ms % 1000 === 0
      ? `${ms / 1000} s`
      : `${ms} ms`;

/**
 * Runs one Sprites call, bounded by `timeoutMs`, logging a start line and an end line (ok, failed,
 * or timed out, with the duration). At the bound it aborts `signal`, for `call` to cut its request
 * or close what it holds, and rejects with a `SpriteTimeoutError` naming sprite, op and bound
 * whether or not `call` ever settles. `outcome` words a resolved value for the end line.
 */
export async function spriteCall<T>(
  ops: SpriteOps,
  name: string,
  { op, timeoutMs = ops.timeoutMs, known = [] }: CallOptions,
  call: (signal: AbortSignal) => Promise<T>,
  outcome: (value: T) => string = () => "ok",
): Promise<T> {
  const log = (line: string) =>
    ops.log(
      redact(`sprite ${name} ${op}: ${line}`, [
        ...ops.secrets.values(),
        ...known,
      ]),
    );
  log("start");
  const started = Date.now();
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new SpriteTimeoutError(
        `sprite ${name}: ${op} timed out after ${formatBound(timeoutMs)}`,
      );
      abort.abort(err);
      reject(err);
    }, timeoutMs);
  });
  try {
    const value = await Promise.race([call(abort.signal), timedOut]);
    log(`${outcome(value)} in ${Date.now() - started}ms`);
    return value;
  } catch (err) {
    log(
      err instanceof SpriteTimeoutError
        ? `timed out after ${timeoutMs}ms`
        : `failed in ${Date.now() - started}ms: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const isNotFound = (err: unknown) =>
  err instanceof APIError && err.statusCode === 404;

/** Whether the sprite exists; any error but a 404 throws. */
export function spriteExists(ops: SpriteOps, name: string): Promise<boolean> {
  return spriteCall(
    ops,
    name,
    { op: "get" },
    async () => {
      try {
        await clientFor(ops, name).getSprite(name);
        return true;
      } catch (err) {
        if (isNotFound(err)) return false;
        throw err;
      }
    },
    (exists) => (exists ? "ok" : "not found"),
  );
}

/**
 * The labels on an environment's base sprite. Agents run as worktrees on it rather than on
 * sprites of their own, so `role:base` is the only role a sky sprite carries.
 */
export const baseSpriteLabels = (envId: string, repo: string) => [
  "sky",
  `env:${envId}`,
  `repo:${repo}`,
  "role:base",
];

/**
 * A label as a v2 sprite carries it. Sprites 2 refuses the whole create with `invalid_config`
 * ("labels.2 has invalid format") for the `/` in `repo:owner/name`, which v1 takes. Letters,
 * digits, `_` and `:` passed in that create, so a v2 label keeps those and puts `_` for any other
 * character: `repo:owner/name` goes out as `repo:owner_name`.
 */
export const v2Label = (label: string) => label.replace(/[^A-Za-z0-9_:]/g, "_");

/**
 * Creates the sprite unless it exists, so a rerun after any interruption starts from one, then
 * sets `labels` on it, new or existing: the update writes the full list, so a changed repo or a
 * sprite whose earlier label call never landed is brought up to date on the next provision. Only
 * `labels` is sent; the update leaves the fields it omits, url settings included, as they stand.
 * A v2 sprite gets its labels through `v2Label`.
 */
export async function ensureSprite(
  ops: SpriteOps,
  name: string,
  given: string[],
  size?: V2Size,
): Promise<void> {
  const labels = spriteVersionOf(name) === "v2" ? given.map(v2Label) : given;
  if (!(await spriteExists(ops, name))) {
    // a v2 create returns once the sprite is running, which the API says can take minutes
    const timeoutMs =
      spriteVersionOf(name) === "v2" ? ops.longTimeoutMs : undefined;
    await spriteCall(ops, name, { op: "create", timeoutMs }, async (signal) => {
      if (spriteVersionOf(name) === "v2") {
        await createV2Sprite(clientFor(ops, name), name, labels, size, signal);
      } else {
        await ops.client.createSprite(name);
      }
    });
  }
  // best-effort: a sprite without labels still works, so a failure is logged by `spriteCall` and not thrown
  await spriteCall(ops, name, { op: "label" }, () =>
    clientFor(ops, name).updateSprite(name, { labels }),
  ).catch(() => {});
}

/** A v2 sprite's size, set in `config` at create and fixed after. */
export type V2Size = { memoryGb: number; cpus: number };

/** The most memory a sprite can have and still suspend; past it Sprites 2 warm-stops instead. */
export const V2_SUSPEND_MAX_GB = 16;

/**
 * The `config` a v2 sprite is created with. Memory and CPU are limits of the sprite. `auto_idle` is
 * `suspend` up to `V2_SUSPEND_MAX_GB`, which keeps an idle sprite's processes and memory, so a runner
 * waiting on a person is still there when it wakes. Above that a sprite can't save its memory, and a
 * suspend falls back to a warm stop; `warm` is sent instead, which stops its processes, so a runner
 * still waiting when the sprite idles is gone and `wakeDecidedRun` reports `runner_lost`.
 */
export const v2ConfigFor = ({ memoryGb, cpus }: V2Size) => ({
  max_ram_gb: memoryGb,
  max_cpus: cpus,
  auto_idle: memoryGb <= V2_SUSPEND_MAX_GB ? "suspend" : "warm",
});

async function v2Request(
  client: SpritesClient,
  name: string,
  {
    path,
    method = "POST",
    body,
    signal,
    known = [],
  }: {
    path: string;
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    /** Values the error's copy of the answer must not carry, as a body can echo what was sent. */
    known?: readonly string[];
  },
): Promise<Response> {
  const res = await fetch(
    `${client.baseURL}/v1/sprites${name ? `/${encodeURIComponent(name)}` : ""}${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${client.token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    },
  );
  if (!res.ok) {
    // redacted before it is cut: a cut through a secret leaves a fragment redaction no longer matches
    const detail = redact(await res.text().catch(() => ""), known).slice(
      0,
      300,
    );
    throw new APIError(
      `sprites ${method} ${path || "/"} failed with status ${res.status}${detail ? `: ${detail}` : ""}`,
      { statusCode: res.status },
    );
  }
  return res;
}

async function createV2Sprite(
  client: SpritesClient,
  name: string,
  labels: string[],
  size: V2Size | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (!size)
    throw new Error(`sprite ${name}: a v2 sprite is created with a size`);
  const res = await v2Request(client, "", {
    path: "",
    body: { name, labels, config: v2ConfigFor(size) },
    signal,
  });
  await res.body?.cancel().catch(() => {});
}

/**
 * Holds a v2 sprite awake for `durationMs` (the API allows an hour at most) with a keep-awake lease,
 * which also starts the sprite if it is stopped. Each lease replaces the last, so it is renewed
 * before it ends; `endKeepAwake` ends one early.
 */
export function keepSpriteAwake(
  ops: SpriteOps,
  name: string,
  durationMs: number,
  options: CallOptions,
): Promise<void> {
  return tracked(
    ops,
    name,
    options,
    spriteCall(ops, name, options, async (signal) => {
      const res = await v2Request(clientFor(ops, name), name, {
        path: "/keep-awake",
        body: { duration_ms: durationMs },
        signal,
      });
      await res.body?.cancel().catch(() => {});
    }),
  );
}

/** Ends a v2 sprite's keep-awake lease, so it can idle at once. */
export function endKeepAwake(
  ops: SpriteOps,
  name: string,
  options: CallOptions,
): Promise<void> {
  return tracked(
    ops,
    name,
    options,
    spriteCall(ops, name, options, async (signal) => {
      const res = await v2Request(clientFor(ops, name), name, {
        path: "/keep-awake",
        method: "DELETE",
        signal,
      });
      await res.body?.cancel().catch(() => {});
    }),
  );
}

/**
 * A service as Sprites 2 takes it, at `PUT /v1/sprites/{name}/services/{service}` (`ServiceDefinition`
 * in the beta-2026-12-01 spec): the fields Sky sends, and `endpoint`, which no service Sky creates sets.
 * The SDK's `createService` sends Sprites 1's body (`cmd`, `args`, `dir`, `http_port`), which Sprites 2
 * doesn't take, so a v2 service goes out through `v2Request` instead.
 */
export type V2ServiceDefinition = {
  process?: { argv?: string[]; cwd?: string; env?: Record<string, string> };
  endpoint?: { port: number; protocol: "http" | "tcp" };
  needs?: string[];
};

/**
 * How much of a v2 service log's NDJSON is read, from its end, in characters (1 MiB only for ASCII). The
 * spec gives the logs route only `follow` and `timeout_ms`, so Sky sends no line limit, and an app's
 * retained log can be any size: the reader keeps the last `V2_LOG_READ_MAX` characters itself.
 */
export const V2_LOG_READ_MAX = 1_048_576;

/**
 * How much output a v2 log read must hold, in characters of its `log` entries joined, its leading and
 * trailing whitespace left out, for the read to be taken as cut even when Sky's own `V2_LOG_READ_MAX`
 * didn't cut it. A preview's margin is counted in the same characters of the same trimmed text, so a read
 * the floor takes as cut holds at least twice its margin of output. The sprite keeps a window of its newest
 * events and drops the oldest with no signal at all: on the sprite-local socket the
 * window measured about 195-200 KB, with `truncated` false on every event and no header or body key saying
 * so. The window drops only what it couldn't hold, so a reply shorter than the window had nothing before
 * it. A read with less output than this floor is taken as whole, and at or past it Sky assumes the drop
 * happened and the read's head may be the back half of a secret. The floor is an assumption about the
 * org-level stream's window, which is unmeasured (SKY-348): 16,384 characters (twice `REDACTION_MARGIN`)
 * sits about 12 times under the sprite-local window, so a smaller org-level window still clears it. If
 * SKY-348 measures a window at or under this floor, the floor moves down with it. At today's preview window
 * of 9,692 characters (`OUTPUT_TAIL + REDACTION_MARGIN`) the floor changes nothing: a read it takes as cut
 * holds more output than the window, so the window's own cut gives it the same margin. It is kept as a
 * guard, for one comparison, because SKY-348 may measure a window under it. Counting output, not the
 * reply, has one blind spot: a window filled by events far larger than the output they carry can hold
 * under 16,384 characters of output and still have dropped its oldest events.
 */
export const V2_LOG_CUT_FLOOR = 16_384;

// the last `max` characters of a body, read as a stream so at most twice that and one chunk is held, and
// whether anything before them was cut; the first line is dropped when it was, since the cut may go through it
async function lastLines(
  res: Response,
  max: number,
): Promise<{ text: string; cut: boolean }> {
  if (!res.body) return { text: "", cut: false };
  const decoder = new TextDecoder();
  let text = "";
  let cut = false;
  for await (const chunk of res.body) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > 2 * max) {
      text = text.slice(-max);
      cut = true;
    }
  }
  text += decoder.decode();
  if (text.length > max) {
    text = text.slice(-max);
    cut = true;
  }
  if (!cut) return { text, cut };
  const newline = text.indexOf("\n");
  return { text: newline < 0 ? "" : text.slice(newline + 1), cut };
}

// a reply's JSON, parsed. `JSON.parse`'s own error quotes the text around where it failed, which can be
// part of a secret the reply echoes, so this throws a fixed message instead
function parseReply(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} failed: the sprite replied with invalid JSON`);
  }
}

/**
 * An NDJSON body's lines, parsed; with `max`, only those in its last `max` characters, and `cut` says
 * whether anything before them was. A line that isn't valid JSON is skipped and counted, so the rest still
 * reads, and `ops.log` says how many were skipped and where the first was (its line in what was read and
 * its byte offset), never what it held. Sprites 2 reports an operation that failed after its stream
 * started as an `error` line under a 200, which throws here.
 */
async function v2Events(
  ops: SpriteOps,
  name: string,
  res: Response,
  what: string,
  max?: number,
): Promise<{ events: Record<string, unknown>[]; cut: boolean }> {
  const { text, cut } =
    max === undefined
      ? { text: await res.text(), cut: false }
      : await lastLines(res, max);
  const events: Record<string, unknown>[] = [];
  let skipped = 0;
  let first: { line: number; byte: number } | undefined;
  let byte = 0;
  for (const [i, line] of text.split("\n").entries()) {
    if (line.trim()) {
      try {
        events.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        skipped += 1;
        first ??= { line: i + 1, byte };
      }
    }
    byte += Buffer.byteLength(line) + 1;
  }
  if (first) {
    ops.log(
      `sprite ${name} ${what}: skipped ${skipped === 1 ? "1 line that wasn't" : `${skipped} lines that weren't`} valid JSON, the first at line ${first.line} (byte ${first.byte}) of what was read`,
    );
  }
  const failed = events.find((e) => e.type === "error");
  if (failed) {
    const error = failed.error as { code?: string; message?: string } | null;
    const reason = [error?.code, error?.message].filter(Boolean).join(": ");
    throw new Error(`${what} failed: ${reason || "no reason given"}`);
  }
  return { events, cut };
}

const v2ServicePath = (service: string) =>
  `/services/${encodeURIComponent(service)}`;

/**
 * Creates or replaces a service on a v2 sprite, reading the stream the PUT answers with to its end.
 * `known` are values the definition carries (its env's secrets), kept out of a refusal's error.
 */
export async function putV2Service(
  ops: SpriteOps,
  name: string,
  service: string,
  definition: V2ServiceDefinition,
  signal: AbortSignal,
  known: readonly string[] = [],
): Promise<void> {
  const res = await v2Request(clientFor(ops, name), name, {
    path: v2ServicePath(service),
    method: "PUT",
    body: definition,
    signal,
    known: [...ops.secrets.values(), ...known],
  });
  await v2Events(ops, name, res, `creating service ${service}`);
}

/**
 * A v2 service's `runtime` as `GET …/services/{service}` reports it; `undefined` when the sprite has no
 * such service. The spec says what it carries (whether it is running, its process, its last `error`)
 * but leaves its fields unnamed, so the runtime stays untyped and `v2ServiceStatus` reads what it can.
 * `known`, with the server's secrets, is kept out of a failed read's error.
 */
export async function v2ServiceRuntime(
  ops: SpriteOps,
  name: string,
  service: string,
  signal: AbortSignal,
  known: readonly string[] = [],
): Promise<Record<string, unknown> | undefined> {
  let res: Response;
  try {
    res = await v2Request(clientFor(ops, name), name, {
      path: v2ServicePath(service),
      method: "GET",
      signal,
      known: [...ops.secrets.values(), ...known],
    });
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
  const runtime = (
    parseReply(await res.text(), `reading service ${service}`) as {
      data?: { runtime?: unknown };
    } | null
  )?.data?.runtime;
  return runtime && typeof runtime === "object"
    ? (runtime as Record<string, unknown>)
    : {};
}

/**
 * The most of a v2 runtime's own `status` or `state` string that is passed on, before `cut` marks how much
 * it dropped.
 */
export const V2_STATUS_MAX = 64;

/**
 * How a v2 service is doing, from its `runtime`: `missing` when there is no such service, `running` or
 * `stopped` from a boolean `running`, else a `status` or `state` string, redacted by `known` and cut to
 * `V2_STATUS_MAX` characters with `cut`'s marker, else `unknown`. The string is the sprite's and reaches the
 * status route's body and a failed start's detail.
 */
export function v2ServiceStatus(
  runtime: Record<string, unknown> | undefined,
  known: readonly string[] = [],
): string {
  if (!runtime) return "missing";
  if (typeof runtime.running === "boolean") {
    return runtime.running ? "running" : "stopped";
  }
  const status = runtime.status ?? runtime.state;
  return typeof status === "string"
    ? cut(redact(status, known), V2_STATUS_MAX)
    : "unknown";
}

/**
 * The output a v2 service's log holds, one entry per `log` event, each one's `data` as the sprite sent it:
 * an entry may be a raw chunk of output that ends mid-line, or hold several lines, so nothing is taken off
 * it. No follow, so the answer is what is buffered, and only the events in its last `V2_LOG_READ_MAX`
 * characters of NDJSON are parsed. `cut` says the read's head may be missing: Sky's own cap cut it, or its
 * entries hold at least `V2_LOG_CUT_FLOOR` characters of output, past which the sprite's own unsignalled
 * window drop is assumed. `known`, with the server's secrets, is kept out of a failed read's error.
 */
export async function v2ServiceLogs(
  ops: SpriteOps,
  name: string,
  service: string,
  signal: AbortSignal,
  known: readonly string[] = [],
): Promise<{ entries: string[]; cut: boolean }> {
  const res = await v2Request(clientFor(ops, name), name, {
    path: `${v2ServicePath(service)}/logs`,
    method: "GET",
    signal,
    known: [...ops.secrets.values(), ...known],
  });
  const { events, cut } = await v2Events(
    ops,
    name,
    res,
    `reading the log of ${service}`,
    V2_LOG_READ_MAX,
  );
  const entries = events
    .filter((e) => e.type === "log" && typeof e.data === "string")
    .map((e) => String(e.data));
  // the floor counts the output's characters without its leading and trailing whitespace, the unit and
  // the text a preview's margin is counted in
  const output = entries.join("").trim().length;
  return { entries, cut: cut || output >= V2_LOG_CUT_FLOOR };
}

export type ExecOutcome = { exitCode: number; stdout: string; stderr: string };

/**
 * The sprite answered, but what the exec produced could not be read back from it: the SDK could not
 * parse its HTTP exec stream (its frames carry no length, so output an intermediary re-chunks is
 * misread), or `execCapped`'s wrapper could not stage its output, or left files past their bounds.
 * The sprite is reachable; the exec is not usable.
 */
export class SpriteExecStreamError extends Error {}

// the plain `Error`s `execFileHTTP` throws for a stream it cannot parse; transport failures are not these
const STREAM_DECODE =
  /^(Unsupported HTTP exec frame|Invalid HTTP exec exit frame|HTTP exec response did not include)/;

const isStreamDecodeError = (err: unknown): err is Error =>
  err instanceof Error &&
  err.constructor === Error &&
  STREAM_DECODE.test(err.message);

/**
 * Tells `ops.health` how a call to the sprite went, and passes the call's outcome on untouched. A
 * call that ran out of a long bound (a clone, a setup), or that the caller's `signal` cut, says
 * nothing of the sprite and is not told; one under the short bound counts its timeout as a failure
 * to answer.
 */
async function tracked<T>(
  ops: SpriteOps,
  name: string,
  {
    timeoutMs = ops.timeoutMs,
    signal,
  }: Pick<CallOptions, "timeoutMs"> & { signal?: AbortSignal },
  call: Promise<T>,
): Promise<T> {
  try {
    const value = await call;
    ops.health?.contact(name);
    return value;
  } catch (err) {
    const timedOut = err instanceof SpriteTimeoutError;
    if ((timedOut && timeoutMs > ops.timeoutMs) || signal?.aborted) throw err;
    try {
      ops.health?.failed(name, err, timedOut);
    } catch {
      // a health record that can't be kept never changes how the call ended
    }
    throw err;
  }
}

/**
 * Runs `argv` in the sprite over the SDK's HTTP exec (no WebSocket, no TTY) and waits for it to
 * exit. A nonzero exit resolves with its outcome; only transport and API errors throw, the bound
 * running out included, which also cuts the request (and with it the process). `signal` cuts it the
 * same way, early, and the call then rejects with its abort.
 */
export function execInSprite(
  ops: SpriteOps,
  name: string,
  [file, ...args]: [string, ...string[]],
  options: CallOptions & { cwd?: string; signal?: AbortSignal },
): Promise<ExecOutcome> {
  return tracked(
    ops,
    name,
    options,
    spriteCall(
      ops,
      name,
      options,
      async (bound) => {
        const signal = options.signal
          ? AbortSignal.any([bound, options.signal])
          : bound;
        try {
          const result = await clientFor(ops, name)
            .sprite(name)
            .execFileHTTP(file, args, { cwd: options.cwd, signal });
          return toOutcome(result);
        } catch (err) {
          if (err instanceof ExecError) return toOutcome(err.result);
          if (isStreamDecodeError(err)) {
            throw new SpriteExecStreamError(
              `sprite ${name}: ${options.op} exec stream could not be decoded: ${err.message}`,
              { cause: err },
            );
          }
          throw err;
        }
      },
      (out) => (out.exitCode === 0 ? "ok" : `exited ${out.exitCode}`),
    ),
  ).then((out) => {
    if (out.exitCode === SIGKILLED) {
      try {
        ops.onExecKilled?.(name);
      } catch (err) {
        ops.log(`sprite ${name} ${options.op}: onExecKilled failed: ${err}`);
      }
    }
    return out;
  });
}

// 128 + SIGKILL: what the kernel's OOM killer, or the sprite's own, leaves as an exit status
const SIGKILLED = 137;

const toOutcome = (r: ExecError["result"]): ExecOutcome => ({
  exitCode: r.exitCode,
  stdout: r.stdout.toString(),
  stderr: r.stderr.toString(),
});

// $1 the log, $2 the tail's byte count, the rest the argv; only a failure writes `<log>.tail`.
//
// The argv's output goes to the log, so the exec's connection carries nothing while it runs, and
// Sprites' proxy drops a silent exec. Measured on one incident: a silent `sleep 660` was cut at
// 303.9 s while it kept running, and an exec printing a line every 20 s was still open at 400 s.
// So a ticker, in the same shell, writes one dot to the exec's stdout every 20 s (`SKY_EXEC_TICK`
// seconds, so tests can run it fast) until the argv ends. A step can then outlive the proxy's
// silence limit, and only `sprites.longTimeoutMs` ends it. The dots go to the exec's stdout alone,
// never the log or the tail, and the ticker's `sleep` writes nothing, so it cannot hold the exec
// open. The ticker is killed when the argv ends. The wrapper sets no trap, so a signal ends it at
// once instead of waiting for the argv, and the ticker then stops at its next poll of its parent
// without printing another dot.
export const LOGGED_EXEC = [
  "log=$1; bytes=$2; shift 2; parent=$$",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template
  '(while kill -0 "$parent" 2>/dev/null; do sleep "${SKY_EXEC_TICK:-20}" >/dev/null 2>&1; kill -0 "$parent" 2>/dev/null && printf .; done) &',
  "ticker=$!",
  '"$@" >"$log" 2>&1; rc=$?',
  "kill $ticker 2>/dev/null",
  '[ $rc -eq 0 ] || tail -c "$bytes" "$log" >"$log.tail"',
  "exit $rc",
].join("\n");

/**
 * Runs `argv` like `execInSprite`, but with its stdout and stderr together in `log` in the sprite,
 * so nothing of the command's own output crosses the HTTP exec, only the wrapper's keep-alive dots
 * and the exit frame: its frames carry no length, and output an intermediary re-chunks is misread
 * or rejected. On a nonzero exit, `tail` is the log's last `tailBytes` bytes, and one more when the log
 * is longer, read back as bytes and decoded; empty when that read fails. `cut` says the log was longer
 * than `tailBytes`, so `tail` starts partway through it, and then at the first whole character.
 */
export async function execLogged(
  ops: SpriteOps,
  name: string,
  argv: [string, ...string[]],
  {
    log,
    tailBytes,
    ...options
  }: CallOptions & {
    cwd?: string;
    signal?: AbortSignal;
    log: string;
    tailBytes: number;
  },
): Promise<{ exitCode: number; tail: string; cut: boolean }> {
  // one byte past `tailBytes`: a tail that holds it came from a log longer than `tailBytes`
  const { exitCode } = await execInSprite(
    ops,
    name,
    ["sh", "-c", LOGGED_EXEC, "sh", log, `${tailBytes + 1}`, ...argv],
    options,
  );
  if (exitCode === 0) return { exitCode, tail: "", cut: false };
  // the raw bytes, counted as `tail -c` counts them, whatever they decode to
  const bytes = await spriteCall(
    ops,
    name,
    { op: "read-tail", known: options.known },
    (signal) => readBounded(ops, name, `${log}.tail`, tailBytes + 1, signal),
  ).catch(() => Buffer.alloc(0));
  const cut = bytes.length > tailBytes;
  // a cut inside a character leaves its continuation bytes first (at most 3 in UTF-8); they are dropped,
  // so the text starts at a whole character
  let start = 0;
  while (cut && start < 3 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return { exitCode, tail: bytes.subarray(start).toString("utf8"), cut };
}

/** `CAPPED_EXEC`'s own exit when it could not make its directory or stage the files in it. */
export const CAPPED_WRAPPER_FAILED = 125;

// $1 a directory the call owns, which `mkdir` refuses when it already exists; $2 the byte cap; the rest
// the argv. Stdout goes whole to `full`, which never crosses the wire: `head` keeps its first $2 bytes,
// `size` the full byte count, and the argv's own exit status is the script's. Nothing reaches stderr,
// which would share the exec with the exit frame, so the wrapper's own failures exit
// `CAPPED_WRAPPER_FAILED` instead.
export const CAPPED_EXEC = [
  "exec 2>/dev/null",
  "dir=$1",
  "cap=$2",
  "shift 2",
  `mkdir -m 700 "$dir" || exit ${CAPPED_WRAPPER_FAILED}`,
  '"$@" >"$dir/full"',
  "rc=$?",
  `wc -c <"$dir/full" >"$dir/size" || exit ${CAPPED_WRAPPER_FAILED}`,
  `head -c "$cap" "$dir/full" >"$dir/head" || exit ${CAPPED_WRAPPER_FAILED}`,
  'rm -f "$dir/full"',
  "exit $rc",
].join("; ");

// a decimal byte count and its newline
const SIZE_FILE_MAX = 64;

/**
 * Reads a file in the sprite over the filesystem API, keeping at most `maxBytes` of it: past that it
 * stops reading and throws `SpriteExecStreamError`. The SDK's `readFile` buffers the whole body, and
 * any process in the sprite can swap a file for a larger one, or a link to one, before it is read.
 */
async function readBounded(
  ops: SpriteOps,
  name: string,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  if (spriteVersionOf(name) === "v2") {
    return readBoundedByExec(ops, name, path, maxBytes, signal);
  }
  const client = ops.client;
  const url = new URL(
    `${client.baseURL}/v1/sprites/${encodeURIComponent(name)}/fs/read`,
  );
  url.searchParams.set("path", path);
  url.searchParams.set("workingDir", "/");
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${client.token}` },
    signal,
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new FilesystemError(
      `read failed with status ${res.status}`,
      res.status === 404 ? "ENOENT" : "UNKNOWN",
      path,
      "read",
    );
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        throw new SpriteExecStreamError(
          `sprite ${name}: ${path} holds more than ${maxBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

// Sprites 2 has no file-read endpoint, so a read there is `head`, which stops at the bound however large
// the file, piped through `base64` so what crosses the exec is plain ASCII. $1 the path, $2 the byte count
export const READ_BY_EXEC =
  'set -o pipefail; head -c "$2" -- "$1" | base64 -w0';

/** `readBounded` for a sprite with no filesystem read: the same bound and the same errors, over exec. */
async function readBoundedByExec(
  ops: SpriteOps,
  name: string,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const out = await execInSprite(
    ops,
    name,
    ["bash", "-c", READ_BY_EXEC, "bash", path, `${maxBytes + 1}`],
    // the call's own bound is the caller's `spriteCall`; this one only passes its abort on
    { op: "read-exec", signal },
  );
  if (out.exitCode !== 0) {
    throw new FilesystemError(
      `read failed with exit code ${out.exitCode}`,
      /No such file/.test(out.stderr) ? "ENOENT" : "UNKNOWN",
      path,
      "read",
    );
  }
  const bytes = Buffer.from(out.stdout.trim(), "base64");
  if (bytes.length > maxBytes) {
    throw new SpriteExecStreamError(
      `sprite ${name}: ${path} holds more than ${maxBytes} bytes`,
    );
  }
  return bytes;
}

/** A small file in the sprite as text: the filesystem read on v1, `readBoundedByExec` on v2. */
export async function readSpriteText(
  ops: SpriteOps,
  name: string,
  path: string,
  maxBytes = 1_000_000,
): Promise<string> {
  if (spriteVersionOf(name) === "v1") {
    return ops.client.sprite(name).filesystem("/").readFile(path, "utf8");
  }
  return (
    await readBoundedByExec(
      ops,
      name,
      path,
      maxBytes,
      new AbortController().signal,
    )
  ).toString("utf8");
}

/**
 * Removes `path` and what is under it, and counts one already gone as removed: the filesystem
 * delete on v1, `rm -rf` over exec on v2, which has no delete endpoint.
 */
export async function removeSpritePath(
  ops: SpriteOps,
  name: string,
  path: string,
  options: CallOptions,
): Promise<void> {
  if (spriteVersionOf(name) === "v1") {
    await spriteCall(ops, name, options, () =>
      ops.client
        .sprite(name)
        .filesystem("/")
        .rm(path, { recursive: true, force: true }),
    );
    return;
  }
  const out = await execInSprite(ops, name, ["rm", "-rf", "--", path], options);
  if (out.exitCode !== 0) {
    throw new FilesystemError(
      `remove failed with exit code ${out.exitCode}`,
      "UNKNOWN",
      path,
      "rm",
    );
  }
}

export type CappedOutput = {
  exitCode: number;
  /** The first `maxBytes` of stdout, cut back to a whole line when it was longer. */
  stdout: string;
  /** Stdout's full size in bytes. */
  size: number;
  truncated: boolean;
};

/**
 * Runs `argv` like `execInSprite`, but its stdout goes to files in a directory of the call's own in
 * the sprite, so nothing but the exit frame crosses the HTTP exec, which misreads output an
 * intermediary re-chunks. What comes back is read over the filesystem API and is never more than
 * `maxBytes`, however large the output. Nothing is read for a nonzero exit; the wrapper's own failure
 * throws `SpriteExecStreamError`. The directory is removed on every path, without waiting on it.
 */
export async function execCapped(
  ops: SpriteOps,
  name: string,
  argv: [string, ...string[]],
  { maxBytes, ...options }: CallOptions & { cwd?: string; maxBytes: number },
): Promise<CappedOutput> {
  const dir = `/tmp/sky-exec-${randomUUID()}`;
  try {
    const { exitCode } = await execInSprite(
      ops,
      name,
      ["sh", "-c", CAPPED_EXEC, "sh", dir, `${maxBytes}`, ...argv],
      options,
    );
    if (exitCode === CAPPED_WRAPPER_FAILED) {
      throw new SpriteExecStreamError(
        `sprite ${name}: ${options.op} could not stage its output in the sprite`,
      );
    }
    if (exitCode !== 0)
      return { exitCode, stdout: "", size: 0, truncated: false };
    const [head, size] = await Promise.all([
      spriteCall(
        ops,
        name,
        { op: "read-capped", known: options.known },
        (signal) => readBounded(ops, name, `${dir}/head`, maxBytes, signal),
      ),
      spriteCall(ops, name, { op: "read-size" }, (signal) =>
        readBounded(ops, name, `${dir}/size`, SIZE_FILE_MAX, signal),
      ).then((bytes) => bytes.toString("utf8")),
    ]);
    const total = Number.parseInt(size.trim(), 10);
    if (!Number.isSafeInteger(total) || total < head.length) {
      throw new SpriteExecStreamError(
        `sprite ${name}: ${options.op} left an unreadable size file`,
      );
    }
    if (total <= maxBytes) {
      return {
        exitCode,
        stdout: head.toString("utf8"),
        size: total,
        truncated: false,
      };
    }
    // back to the last newline: a secret redaction looks for is then whole or gone, never half of one
    const text = head.toString("utf8");
    const cut = text.lastIndexOf("\n");
    return {
      exitCode,
      stdout: cut < 0 ? "" : text.slice(0, cut + 1),
      size: total,
      truncated: true,
    };
  } finally {
    // not awaited: on a hung sprite it would hold the answer for another bound, and a failure leaves
    // only files in the sprite's /tmp
    void removeSpritePath(ops, name, dir, { op: "rm-capped" }).catch(() => {});
  }
}

// Sprites 1 names the new checkpoint only in the `complete` message's text; Sprites 2 ends the stream
// with an `info` line, `  ID: vN`, and no `complete`
const CREATED = /^Checkpoint (\S+) created/;
const ID_LINE = /^\s*ID:\s*(\S+)\s*$/;

/** Checkpoints the sprite, bounded by `ops.longTimeoutMs`, and resolves with the new checkpoint's id. */
export function checkpointSprite(
  ops: SpriteOps,
  name: string,
  comment?: string,
): Promise<string> {
  return spriteCall(
    ops,
    name,
    { op: "checkpoint", timeoutMs: ops.longTimeoutMs },
    async (signal) => {
      const stream = await clientFor(ops, name)
        .sprite(name)
        .createCheckpoint(comment);
      if (signal.aborted) stream.close();
      else
        signal.addEventListener("abort", () => stream.close(), { once: true });
      let id: string | undefined;
      for await (const message of stream) {
        if (message.type === "error") {
          throw new Error(message.error ?? "checkpoint failed");
        }
        if (message.type === "complete") {
          id = CREATED.exec(message.data ?? "")?.[1] ?? id;
        } else if (message.type === "info") {
          id = ID_LINE.exec(message.data ?? "")?.[1] ?? id;
          // the last line a v2 create sends: it has no `complete` after it, which the SDK's stream
          // reads as a dropped connection once it runs out of lines, so it is left here
          if (id) break;
        }
      }
      if (!id) throw new Error("checkpoint completed without naming its id");
      return id;
    },
  );
}

/** Destroys the sprite; one already gone counts as destroyed. */
export function destroySprite(ops: SpriteOps, name: string): Promise<void> {
  return spriteCall(
    ops,
    name,
    { op: "delete" },
    async () => {
      try {
        await clientFor(ops, name).deleteSprite(name);
        return "ok";
      } catch (err) {
        if (isNotFound(err)) return "already gone";
        throw err;
      }
    },
    (outcome) => outcome,
  ).then(() => {});
}

// Sprites 2's `fs/write` writes as root and makes missing parents as root, and the beta has no owner
// option and no chown endpoint. The sprite's user then can't remove the file from the sticky /tmp, or
// read a 0600 one. So on a v2 sprite the parents are made first as that user, and the file is given to
// that user after the write. Each runs as `sh -c <script> sh <path>`.
export const V2_MAKE_PARENTS = `mkdir -p -- "$(dirname -- "$1")"`;
export const V2_TAKE_FILE = `sudo chown -- "$(id -u):$(id -g)" "$1"`;

async function v2FileStep(
  ops: SpriteOps,
  name: string,
  script: string,
  path: string,
  options: CallOptions,
): Promise<void> {
  const out = await execInSprite(
    ops,
    name,
    ["sh", "-c", script, "sh", path],
    options,
  );
  if (out.exitCode !== 0) {
    throw new FilesystemError(
      `write failed with exit code ${out.exitCode}: ${out.stderr}`,
      "UNKNOWN",
      path,
      "write",
    );
  }
}

/**
 * Writes `data` to an absolute path in the sprite, creating parent directories. The SDK's write
 * takes no signal, so a timeout leaves its request to finish or fail on its own. On a v2 sprite the
 * file and the parents it needed end up owned by the sprite's user, as on v1.
 */
export async function writeSpriteFile(
  ops: SpriteOps,
  name: string,
  path: string,
  data: string | Buffer,
  { mode, ...options }: CallOptions & { mode?: number },
): Promise<void> {
  const v2 = spriteVersionOf(name) === "v2";
  if (v2) await v2FileStep(ops, name, V2_MAKE_PARENTS, path, options);
  await tracked(
    ops,
    name,
    options,
    spriteCall(ops, name, options, () =>
      clientFor(ops, name)
        .sprite(name)
        .filesystem("/")
        .writeFile(path, data, { mode }),
    ),
  );
  if (v2) await v2FileStep(ops, name, V2_TAKE_FILE, path, options);
}

// past any run: the runner holds the sprite itself and exits on its own; the server default is undocumented
const RUN_AFTER_DISCONNECT = "24h";
export const OUTPUT_TAIL = 2000;

/**
 * Starts `argv` in a detachable session, stays attached for `watchMs`, then disconnects: the process
 * keeps running in the sprite with nothing held open to it. A plain exec's process is reaped when
 * its connection drops, so this is the one way to leave a process running. Rejects when the process
 * exits nonzero inside the window, with its exit code and output tail, redacted by `ops.secrets` and
 * `known`. A TTY merges stderr into that output, and the SDK reads its exit code from the socket's
 * close, so it is only ever 0 or 1.
 * Bounded by `ops.timeoutMs` past `watchMs`, so a session that never spawns can't hang the caller;
 * the session is closed when the bound runs out.
 */
export function startDetached(
  ops: SpriteOps,
  name: string,
  [file, ...args]: [string, ...string[]],
  {
    cwd,
    env,
    watchMs,
    ...options
  }: Omit<CallOptions, "timeoutMs"> & {
    cwd: string;
    env: Record<string, string>;
    watchMs: number;
  },
): Promise<void> {
  return tracked(
    ops,
    name,
    // the short bound, not the call's: the watch starts at the spawn, so running out means the
    // sprite didn't start the session within `ops.timeoutMs`, a failure to answer
    {},
    spriteCall(
      ops,
      name,
      { ...options, timeoutMs: ops.timeoutMs + watchMs },
      (signal) =>
        watchSession(clientFor(ops, name), name, [file, ...args], {
          cwd,
          env,
          watchMs,
          signal,
          known: [...ops.secrets.values(), ...(options.known ?? [])],
        }),
    ),
  );
}

function watchSession(
  client: SpritesClient,
  name: string,
  [file, ...args]: [string, ...string[]],
  options: {
    cwd: string;
    env: Record<string, string>;
    watchMs: number;
    signal: AbortSignal;
    known: readonly string[];
  },
): Promise<void> {
  const session = client.sprite(name).createSession(file, args, {
    cwd: options.cwd,
    env: options.env,
    maxRunAfterDisconnect: RUN_AFTER_DISCONNECT,
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    let watch: NodeJS.Timeout | undefined;
    let output = "";
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(watch);
      session.close();
      if (err) reject(err);
      else resolve();
    };
    session.stdout.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(
        -(OUTPUT_TAIL + REDACTION_MARGIN),
      );
    });
    session.once("spawn", () => {
      watch = setTimeout(() => settle(), options.watchMs);
    });
    session.once("exit", (code: number) => {
      // output pushed to the stream just before 'exit' may not have reached 'data' yet
      setImmediate(() => {
        // redacted before the tail is taken: a raw tail could split a secret out of redact's reach,
        // and one the window above split sits in the margin the tail drops
        const tail = redact(output, options.known).slice(-OUTPUT_TAIL);
        settle(
          code === 0
            ? undefined
            : new Error(`runner exited ${code} at launch: ${tail.trim()}`),
        );
      });
    });
    // `on`, not `once`: an 'error' emitted after the first, with no listener, would crash the process
    session.on("error", (err: Error) => settle(err));
    options.signal.addEventListener(
      "abort",
      () => settle(options.signal.reason),
      {
        once: true,
      },
    );
  });
}
