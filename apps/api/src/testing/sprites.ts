import { createHash } from "node:crypto";
import { HttpResponse, http, ws } from "msw";
import { server } from "../../../../test/msw.js";
import type { Config } from "../config.js";
import {
  CAPPED_EXEC,
  CAPPED_WRAPPER_FAILED,
  LOGGED_EXEC,
  READ_BY_EXEC,
  spriteVersionOf,
} from "../sprites.js";

export const spritesToken = "sprites-test-token";
/** The Sprites 2 beta org's key; a v2 sprite's calls carry it and no other. */
export const spritesBetaToken = "sprites-beta-test-token";
const SPRITES = "https://api.sprites.dev/v1/sprites";

export const testConfig = (overrides: Partial<Config> = {}): Config => ({
  apiKey: "k".repeat(40),
  codexBin: "/unused/codex",
  codexChatgptBaseUrl: "https://chatgpt.test/backend-api/",
  codexOpenaiBaseUrl: "https://openai.test/v1",
  spritesToken,
  dataDir: "/unused",
  port: 8080,
  claudeOauthToken: "sk-ant-oat01-test-oauth-token",
  claudeOauthTokens: {},
  anthropicApiKey: undefined,
  anthropicApiKeys: {},
  accountEmails: {},
  publicBaseUrl: "https://sky.test",
  runnerBundlePath: "/unused/runner.mjs",
  cliBundlePath: "/unused/sky.mjs",
  uiDir: "/unused/ui",
  runTimeoutMs: 30 * 60_000,
  runProbeMs: 5 * 60_000,
  launchDeadlineMs: 15 * 60_000,
  spriteMinFreeMb: 1024,
  // off, so a launch test sees no cgroup execs unless it asks for the cap
  spriteMemoryLimitMb: 0,
  spriteMemoryReserveMb: 768,
  spritesLongTimeoutMs: 30 * 60_000,
  approvalWaitMs: 5 * 60_000,
  publishWaitMs: 60 * 60_000,
  retiredSettings: [],
  baseProfiles: {},
  webhookSigningKey: "webhook-signing-key-for-tests-0123456789",
  secretEncryptionKey: Buffer.alloc(32, 1),
  ...overrides,
});

export type ExecOutcome = {
  exitCode: number;
  stdout?: string;
  stderr?: string;
};

/** A detachable session as the WebSocket exec endpoint received it. */
export type Session = {
  sprite: string;
  dir: string | null;
  argv: string[];
  env: Record<string, string>;
  tty: boolean;
  detachable: boolean;
  /** The WebSocket URL as sent, query included. */
  url: string;
};

/**
 * The variables a session's `ENV_FILE` exports, parsed back from the `export NAME='value'` lines the
 * launcher writes; empty when the session names no file or the file was never written.
 */
export function envFileOf(
  wire: { files: Map<string, Uint8Array> },
  session: Pick<Session, "env"> | undefined,
): Record<string, string> {
  const path = session?.env.ENV_FILE;
  const bytes = path ? wire.files.get(path) : undefined;
  if (!bytes) return {};
  const text = new TextDecoder().decode(bytes);
  const line = /^export ([A-Za-z_][A-Za-z0-9_]*)='((?:[^']|'\\'')*)'$/gm;
  return Object.fromEntries(
    [...text.matchAll(line)].map(([, name, quoted]) => [
      name,
      (quoted ?? "").replaceAll("'\\''", "'"),
    ]),
  );
}

const READ_PIECE_BYTES = 64 * 1024;

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

// the live API's answer to a name outside its alphabet, which the SDK raises as a 400 APIError
const VALID_NAME = /^[a-z0-9-]+$/;
const invalidName = () =>
  HttpResponse.json(
    { errors: ["invalid sprite name format"] },
    { status: 400 },
  );

/**
 * A Sprites 1 service log entry given as an object: output on `stderr`, split into its lines as a string's
 * are on `stdout`, or an entry that is not output, one of the other types the SDK's `ServiceLogEvent` lists.
 * A log read counts each line of output, and each entry that is not output, as one of the lines it was asked
 * for.
 */
export type ServiceLogEntry =
  | { type: "stderr"; data: string }
  | {
      type: "exit" | "error" | "complete" | "started" | "stopping" | "stopped";
      [key: string]: unknown;
    };

/**
 * A service as the Sprites API holds it: the request body of the PUT that made it. Sprites 1's carries
 * `cmd`, `args`, `dir`, `env` and `http_port`; Sprites 2's `process` and `endpoint`. Both carry `needs`.
 */
export type ServiceRecord = {
  cmd?: string;
  args?: string[];
  env?: Record<string, string>;
  dir?: string;
  needs?: string[];
  http_port?: number;
  process?: { argv?: string[]; cwd?: string; env?: Record<string, string> };
  endpoint?: { port: number; protocol: string };
};

/** The sprite's URL as the API reports it: `<sprite>-<org>.sprites.app`. */
export const spriteUrlOf = (name: string) => `https://${name}-test.sprites.app`;

/** In-memory Sprites API speaking the wire format @fly/sprites reads. */
export function stubSprites() {
  const wire = {
    sprites: new Set<string>(),
    /** Files written through the filesystem API, by absolute path. */
    files: new Map<string, Uint8Array>(),
    /** The octal mode each write asked for, by absolute path. */
    modes: new Map<string, string>(),
    /** Directories a capped exec's wrapper made, until an rm removes them. */
    dirs: new Set<string>(),
    /** Every exec URL, HTTP or WebSocket, query included. */
    execUrls: [] as string[],
    /**
     * One line per call, in order: `create <name>`, `exec <name> <dir> <argv…>` (`… &> <log>` for an
     * `execLogged` wrapper, its inner argv shown), `write <name> <path>`,
     * `session <name> <dir> <argv…>`, `checkpoint <name>`, `get <name>`, `read <name> <path>`,
     * `rm <name> <path>`, `delete <name>`, `label <name>` (the PUT that sets labels).
     */
    calls: [] as string[],
    /** The `calls` line of each HTTP exec the client aborted before it was answered, which the API sees as a dropped connection. */
    cutExecs: [] as string[],
    /** The body of each sprite's last update, by name. */
    updates: new Map<string, { labels?: string[]; url_settings?: unknown }>(),
    /** Each sprite's labels and url settings as the API holds them; an update keeps the fields its body omits. */
    stored: new Map<string, { labels: string[]; url_settings?: unknown }>(),
    sessions: [] as Session[],
    /** The body of each create, by sprite: a v2 sprite's carries its `config`. */
    createBodies: new Map<
      string,
      { labels?: string[]; config?: Record<string, unknown> }
    >(),
    /** Each `POST …/keep-awake` lease on a v2 sprite. */
    keepAwake: [] as { sprite: string; durationMs: number }[],
    /** The sprite of each `DELETE …/keep-awake`, which ends its lease. */
    keepAwakeEnded: [] as string[],
    /** When each v2 sprite's current lease ends, by name; a DELETE removes it. */
    leaseUntil: new Map<string, number>(),
    /** The status a `POST …/keep-awake` answers; anything but 200 changes no lease. */
    keepAwakeStatus: 200,
    /** The status a `DELETE …/keep-awake` answers. */
    keepAwakeEndStatus: 200,
    /** WebSocket exec connections the client has not closed. */
    openSockets: 0,
    // answers `sha256sum <path>` and `mv -f <from> <to>` from `files`, as coreutils would
    exec: (argv: string[], _sprite?: string): ExecOutcome => {
      if (argv[0] === "sha256sum" && argv[1]) {
        const bytes = wire.files.get(argv[1]);
        return bytes
          ? { exitCode: 0, stdout: `${sha256(bytes)}  ${argv[1]}\n` }
          : {
              exitCode: 1,
              stderr: `sha256sum: ${argv[1]}: No such file or directory\n`,
            };
      }
      if (argv[0] === "mv" && argv[1] === "-f" && argv[2] && argv[3]) {
        const bytes = wire.files.get(argv[2]);
        if (!bytes)
          return { exitCode: 1, stderr: `mv: ${argv[2]}: No such file\n` };
        wire.files.delete(argv[2]);
        wire.files.set(argv[3], bytes);
      }
      return { exitCode: 0 };
    },
    /**
     * When set, each session's process prints `output` and exits right after the socket opens; the
     * SDK reads a TTY session's exit from its close code, 1000 as 0 and any other as 1. A list of
     * `output` is sent as one frame each, on ticks of their own, so a value can split across frames.
     */
    sessionExit: undefined as
      | { output: string | readonly string[]; code: 0 | 1 }
      | undefined,
    /**
     * When set, HTTP exec frames are cut into pieces of this many bytes, each on its own tick, as an
     * intermediary may re-chunk them; the SDK takes each read to start a frame, so this breaks it.
     */
    execChunkBytes: undefined as number | undefined,
    /**
     * When set, an exec's stream ends with no exit frame, as when the connection drops mid-run; a
     * capped exec's wrapper is left where the drop caught it, its directory and `full` in place.
     */
    execDrops: false,
    /**
     * When set, a capped exec's wrapper can't write its `head` copy, as on a full /tmp: it exits
     * `CAPPED_WRAPPER_FAILED` with its directory, `full` and `size` left behind.
     */
    tmpFull: false,
    /**
     * Runs once an exec has left its files and before it answers, as a process in the sprite acting
     * between an exec and the reads that follow it.
     */
    afterExec: (_call: string): void => {},
    /** Resolves once every directory a capped exec's wrapper made has been removed by an rm. */
    cleanedUp: (): Promise<void> =>
      Promise.all([...madeDirs.values()].map((d) => d.removed)).then(
        () => undefined,
      ),
    /**
     * A call whose `calls` line this matches gets no answer until the client aborts it (or 5 s
     * pass, then a 503), as a Sprites API that hangs.
     */
    hangs: (_call: string): boolean => false,
    /**
     * Awaited after `hangs` by each exec before it answers, and by each service create before it stores the
     * service: a test returns a promise for a call (matched by its `calls` line) to hold it, as a long build
     * is held, and resolves it to let the call finish.
     */
    gate: (_call: string): Promise<void> | undefined => undefined,
    /** How long a hung call waits before answering 503 when the client never aborts it. */
    hangMs: 5_000,
    /** Resolves once every call `hangs` caught has been answered, whether the client aborted it or not. */
    hangsSettled: (): Promise<void> =>
      Promise.all(inflightHangs).then(() => undefined),
    createStatus: 201,
    updateStatus: 200,
    /**
     * An update whose body this matches answers 503 and changes nothing, as an API that refuses one kind of
     * change (the URL going private) while the rest work; `updateStatus` fails every update.
     */
    updateRefused: (_body: {
      labels?: string[];
      url_settings?: unknown;
    }): boolean => false,
    writeStatus: 200,
    readStatus: 200,
    checkpointLines: undefined as object[] | undefined,
    deleteStatus: 204,
    /** Each sprite's services by name, as `PUT …/services/:name` left them; a delete removes one. */
    services: new Map<string, Map<string, ServiceRecord>>(),
    /**
     * The events a created service streams back before its stream ends; `started` then `complete`
     * unless set. A test makes an app server die at start with an `exit` event.
     */
    serviceEvents: undefined as
      | ((sprite: string, service: string) => object[])
      | undefined,
    /**
     * What a service's log holds, for `GET …/services/:name/logs`; none unless set. A string is output: on
     * Sprites 1, each newline-ended line of it is one entry, and so is a last piece with no newline, as a
     * progress bar writes; on Sprites 2, it is one `log` event's `data` as given, a chunk that may end
     * mid-line or hold several lines. An object is a Sprites 1 entry: `stderr` output, or one that is not
     * output, such as `{ type: "exit" }`.
     */
    serviceLogs: undefined as
      | ((sprite: string, service: string) => (string | ServiceLogEntry)[])
      | undefined,
    /**
     * A v2 service's `runtime`, as `GET …/services/:name` answers it; `{ running: true }` unless set. The
     * spec (beta-2026-12-01) leaves its fields unnamed, so this shape is Sky's reading of it, not a live answer.
     */
    serviceRuntime: undefined as
      | ((sprite: string, service: string) => Record<string, unknown>)
      | undefined,
    /** When each service create was answered and each service read arrived, `Date.now()`, by `calls` line. */
    serviceTimes: [] as { call: string; at: number }[],
    serviceStatus: 200,
    serviceDeleteStatus: 204,
  };
  let checkpoints = 0;
  const madeDirs = new Map<
    string,
    { removed: Promise<void>; resolve: () => void }
  >();
  const enc = new TextEncoder();
  // `mkdir -m 700 <dir>`, then `"$@" >"<dir>/full"`
  const stageCapped = (dir: string, full: Uint8Array) => {
    wire.dirs.add(dir);
    let resolve = () => {};
    const removed = new Promise<void>((r) => {
      resolve = r;
    });
    madeDirs.set(dir, { removed, resolve });
    wire.files.set(`${dir}/full`, full);
  };
  // CAPPED_EXEC as the shell runs it, `outcome` being the argv's; only the exit crosses the wire
  const runCapped = (
    { dir, cap }: { dir: string; cap: number },
    outcome: ExecOutcome,
  ): ExecOutcome => {
    if (wire.dirs.has(dir)) return { exitCode: CAPPED_WRAPPER_FAILED };
    const full = enc.encode(outcome.stdout ?? "");
    stageCapped(dir, full);
    if (wire.execDrops) return { exitCode: outcome.exitCode };
    wire.files.set(`${dir}/size`, enc.encode(`${full.length}\n`));
    if (wire.tmpFull) return { exitCode: CAPPED_WRAPPER_FAILED };
    wire.files.set(`${dir}/head`, full.slice(0, cap));
    wire.files.delete(`${dir}/full`);
    return { exitCode: outcome.exitCode };
  };
  const inflightHangs = new Set<Promise<Response>>();
  const hang = (request: Request) => {
    const answered = new Promise<Response>((resolve) => {
      const answer = () =>
        resolve(HttpResponse.json({ error: "hung" }, { status: 503 }));
      request.signal.addEventListener("abort", answer, { once: true });
      setTimeout(answer, wire.hangMs).unref();
    });
    inflightHangs.add(answered);
    return answered;
  };
  // a sprite the test seeded straight into `sprites` has the default settings
  const storedOf = (name: string) =>
    wire.stored.get(name) ?? { labels: [], url_settings: { auth: "sprite" } };
  // a v2 sprite is reached with the beta org's key, a v1 sprite with the main one
  const authorized = (request: Request, name: unknown) =>
    request.headers.get("authorization") ===
    `Bearer ${spriteVersionOf(String(name)) === "v2" ? spritesBetaToken : spritesToken}`;
  // what Sprites 2 dropped: a call to it is recorded and answered 410, as for an endpoint that is gone
  const gone = (call: string) => {
    wire.calls.push(call);
    return HttpResponse.json(
      { error: "gone in this version" },
      { status: 410 },
    );
  };
  // the three shell reads, removes and lists a v2 sprite's file calls arrive as, answered from `files`
  const v2Fs = (argv: string[]): ExecOutcome | undefined => {
    if (argv[0] === "bash" && argv[2] === READ_BY_EXEC) {
      const bytes = wire.files.get(argv[4] ?? "");
      if (!bytes) {
        return {
          exitCode: 1,
          stderr: `head: cannot open '${argv[4]}' for reading: No such file or directory\n`,
        };
      }
      const kept = bytes.slice(0, Number(argv[5]));
      return { exitCode: 0, stdout: Buffer.from(kept).toString("base64") };
    }
    if (argv[0] === "rm" && argv[1] === "-rf" && argv[2] === "--") {
      const path = argv[3] ?? "";
      for (const p of [...wire.files.keys()]) {
        if (p === path || p.startsWith(`${path}/`)) wire.files.delete(p);
      }
      wire.dirs.delete(path);
      madeDirs.get(path)?.resolve();
      return { exitCode: 0 };
    }
    if (argv[0] === "ls" && argv[1] === "-A" && argv[2] === "--") {
      const path = argv[3] ?? "";
      const names = new Set(
        [...wire.files.keys()]
          .filter((p) => p.startsWith(`${path}/`))
          .map((p) => p.slice(path.length + 1).split("/")[0] ?? ""),
      );
      if (names.size === 0 && !wire.dirs.has(path)) {
        return {
          exitCode: 2,
          stderr: "ls: cannot access: No such file or directory\n",
        };
      }
      return { exitCode: 0, stdout: [...names].map((n) => `${n}\n`).join("") };
    }
    return undefined;
  };

  const execLink = ws.link("wss://api.sprites.dev/v1/sprites/:name/exec");

  server.use(
    http.post(SPRITES, async ({ request }) => {
      const body = (await request.json()) as {
        name: string;
        labels?: string[];
        config?: Record<string, unknown>;
      };
      const { name } = body;
      if (!authorized(request, name))
        return new HttpResponse(null, { status: 401 });
      wire.createBodies.set(name, body);
      wire.calls.push(`create ${name}`);
      // a create that takes as long as the test holds it, as a v2 create does while its sprite boots
      await wire.gate(`create ${name}`);
      if (!VALID_NAME.test(name)) return invalidName();
      // Sprites 2 refuses a label with a `/` (seen live on the beta), and refuses the whole create
      const badLabel = (body.labels ?? []).findIndex((l) => l.includes("/"));
      if (spriteVersionOf(name) === "v2" && badLabel >= 0) {
        return HttpResponse.json(
          {
            error: {
              code: "invalid_config",
              message: `Invalid config: labels.${badLabel} has invalid format.`,
            },
          },
          { status: 400 },
        );
      }
      if (wire.createStatus !== 201) {
        return HttpResponse.json(
          { error: "sprite quota exceeded" },
          { status: wire.createStatus },
        );
      }
      wire.sprites.add(name);
      wire.stored.set(name, { labels: [], url_settings: { auth: "sprite" } });
      return HttpResponse.json(
        {
          id: `spr_${name}`,
          name,
          status: "cold",
          url_settings: { auth: "sprite" },
          labels: [],
        },
        { status: 201 },
      );
    }),
    http.post(`${SPRITES}/:name/exec`, async ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const name = String(params.name);
      const url = new URL(request.url);
      wire.execUrls.push(url.href);
      const argv = url.searchParams.getAll("cmd");
      // execLogged's wrapper: `sh -c <script> sh <log> <bytes> <argv…>`, run here as the shell would
      const logged =
        argv[0] === "sh" && argv[1] === "-c" && argv[2] === LOGGED_EXEC
          ? { log: argv[4] ?? "", bytes: Number(argv[5]), argv: argv.slice(6) }
          : undefined;
      // execCapped's wrapper: `sh -c <script> sh <dir> <cap> <argv…>`; stdout lands in files, as the shell leaves it
      const capped =
        argv[0] === "sh" && argv[1] === "-c" && argv[2] === CAPPED_EXEC
          ? { dir: argv[4] ?? "", cap: Number(argv[5]), argv: argv.slice(6) }
          : undefined;
      const call = `exec ${name} ${url.searchParams.get("dir") ?? "-"} ${
        logged
          ? `${logged.argv.join(" ")} &> ${logged.log}`
          : (capped?.argv ?? argv).join(" ")
      }`;
      wire.calls.push(call);
      let answered = false;
      request.signal.addEventListener(
        "abort",
        () => {
          if (!answered) wire.cutExecs.push(call);
        },
        { once: true },
      );
      if (wire.hangs(call)) {
        // a hung wrapper is still writing `full`
        if (capped) stageCapped(capped.dir, new Uint8Array());
        return hang(request);
      }
      if (!wire.sprites.has(name)) {
        return HttpResponse.json({ error: "not found" }, { status: 404 });
      }
      // a long-running exec, as a build is: held here until the test lets it finish
      await wire.gate(call);
      let outcome =
        (spriteVersionOf(name) === "v2" ? v2Fs(argv) : undefined) ??
        wire.exec(logged?.argv ?? capped?.argv ?? argv, name);
      if (capped) outcome = runCapped(capped, outcome);
      if (logged) {
        if (outcome.exitCode !== 0) {
          const combined = enc.encode(
            (outcome.stdout ?? "") + (outcome.stderr ?? ""),
          );
          wire.files.set(`${logged.log}.tail`, combined.slice(-logged.bytes));
        }
        outcome = { exitCode: outcome.exitCode };
      }
      wire.afterExec(call);
      // one frame per chunk: a stream-id byte, then the payload; exit is [3, code]. A kill (137) is
      // modelled as this exit frame; a real SIGKILLed exec may instead drop the stream with no exit
      // frame, which the SDK raises as an error, not an exit 137 (unverified against the live API)
      const framed = (stream: number, text: string) => {
        const bytes = enc.encode(text);
        const out = new Uint8Array(bytes.length + 1);
        out[0] = stream;
        out.set(bytes, 1);
        return out;
      };
      const frames = [
        ...(outcome.stdout ? [framed(1, outcome.stdout)] : []),
        ...(outcome.stderr ? [framed(2, outcome.stderr)] : []),
        ...(wire.execDrops ? [] : [Uint8Array.of(3, outcome.exitCode)]),
      ].flatMap((whole) => {
        const size = wire.execChunkBytes ?? whole.length;
        const pieces: Uint8Array[] = [];
        for (let at = 0; at < whole.length; at += size) {
          pieces.push(whole.subarray(at, at + size));
        }
        return pieces;
      });
      // the SDK splits frames on read boundaries, so each goes out on its own tick, as the
      // live server flushes them; enqueued together they coalesce into one read
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const frame = frames.shift();
          if (!frame) return controller.close();
          await new Promise((resolve) => setTimeout(resolve, 0));
          controller.enqueue(frame);
        },
      });
      answered = true;
      return new HttpResponse(body, {
        headers: { "content-type": "application/octet-stream" },
      });
    }),
    http.put(`${SPRITES}/:name/fs/write`, async ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const name = String(params.name);
      const query = new URL(request.url).searchParams;
      const path = query.get("path") ?? "";
      wire.calls.push(`write ${name} ${path}`);
      if (wire.hangs(`write ${name} ${path}`)) return hang(request);
      const mode = query.get("mode");
      if (mode) wire.modes.set(path, mode);
      if (wire.writeStatus !== 200) {
        return HttpResponse.json(
          { error: "write failed" },
          { status: wire.writeStatus },
        );
      }
      wire.files.set(path, new Uint8Array(await request.arrayBuffer()));
      return HttpResponse.json({ path, size: wire.files.get(path)?.length });
    }),
    http.get(`${SPRITES}/:name/fs/read`, ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const path = new URL(request.url).searchParams.get("path") ?? "";
      wire.calls.push(`read ${String(params.name)} ${path}`);
      if (spriteVersionOf(String(params.name)) === "v2") {
        return HttpResponse.json({ error: "gone" }, { status: 410 });
      }
      if (wire.readStatus !== 200) {
        return HttpResponse.json(
          { error: "read failed" },
          { status: wire.readStatus },
        );
      }
      const bytes = wire.files.get(path);
      if (!wire.sprites.has(String(params.name)) || !bytes) {
        return HttpResponse.json(
          { error: "no such file", code: "ENOENT", path },
          { status: 404 },
        );
      }
      // in pieces, as a body that size arrives over the network
      let at = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (at >= bytes.length) return controller.close();
          controller.enqueue(bytes.subarray(at, at + READ_PIECE_BYTES));
          at += READ_PIECE_BYTES;
        },
      });
      return new HttpResponse(body, {
        headers: { "content-type": "application/octet-stream" },
      });
    }),
    // a missing path is a 404, which the SDK's `rm` swallows under `force`
    http.delete(`${SPRITES}/:name/fs/delete`, ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const query = new URL(request.url).searchParams;
      const path = query.get("path") ?? "";
      wire.calls.push(`rm ${String(params.name)} ${path}`);
      if (spriteVersionOf(String(params.name)) === "v2") {
        return HttpResponse.json({ error: "gone" }, { status: 410 });
      }
      const inside = [...wire.files.keys()].filter((p) =>
        p.startsWith(`${path}/`),
      );
      if (inside.length > 0 && query.get("recursive") !== "true") {
        return HttpResponse.json(
          { error: "directory not empty", code: "ENOTEMPTY", path },
          { status: 400 },
        );
      }
      const found = wire.files.delete(path) || wire.dirs.delete(path);
      for (const p of inside) wire.files.delete(p);
      madeDirs.get(path)?.resolve();
      if (!found && inside.length === 0) {
        return HttpResponse.json(
          { error: "no such file", code: "ENOENT", path },
          { status: 404 },
        );
      }
      return HttpResponse.json({ path });
    }),
    http.get(`${SPRITES}/:name/fs/list`, ({ params }) =>
      gone(`list ${String(params.name)}`),
    ),
    // the policy endpoints Sprites 2 dropped; a v1 sprite has none either in this stub, so a call to one is a bug
    http.all(`${SPRITES}/:name/policy/:which`, ({ params }) =>
      gone(`policy ${String(params.name)} ${String(params.which)}`),
    ),
    http.post(`${SPRITES}/:name/keep-awake`, async ({ request, params }) => {
      const name = String(params.name);
      if (!authorized(request, name))
        return new HttpResponse(null, { status: 401 });
      wire.calls.push(`keep-awake ${name}`);
      if (spriteVersionOf(name) !== "v2" || !wire.sprites.has(name)) {
        return HttpResponse.json({ error: "not found" }, { status: 404 });
      }
      const { duration_ms } = (await request.json()) as { duration_ms: number };
      wire.keepAwake.push({ sprite: name, durationMs: duration_ms });
      if (wire.keepAwakeStatus !== 200) {
        return HttpResponse.json(
          { error: "keep-awake refused" },
          { status: wire.keepAwakeStatus },
        );
      }
      const until = Date.now() + duration_ms;
      wire.leaseUntil.set(name, until);
      return HttpResponse.json({ until_ms: until });
    }),
    http.get(`${SPRITES}/:name/keep-awake`, ({ request, params }) => {
      const name = String(params.name);
      if (!authorized(request, name))
        return new HttpResponse(null, { status: 401 });
      wire.calls.push(`keep-awake-read ${name}`);
      if (spriteVersionOf(name) !== "v2" || !wire.sprites.has(name)) {
        return HttpResponse.json({ error: "not found" }, { status: 404 });
      }
      return HttpResponse.json({
        keep_awake_until_ms: wire.leaseUntil.get(name) ?? null,
        auto_idle: "suspend",
        idle_timeout_ms: 30_000,
        max_keep_awake_ms: 3_600_000,
      });
    }),
    http.delete(`${SPRITES}/:name/keep-awake`, ({ request, params }) => {
      const name = String(params.name);
      if (!authorized(request, name))
        return new HttpResponse(null, { status: 401 });
      wire.calls.push(`keep-awake-end ${name}`);
      if (spriteVersionOf(name) !== "v2" || !wire.sprites.has(name)) {
        return HttpResponse.json({ error: "not found" }, { status: 404 });
      }
      wire.keepAwakeEnded.push(name);
      if (wire.keepAwakeEndStatus !== 200) {
        return HttpResponse.json(
          { error: "keep-awake end refused" },
          { status: wire.keepAwakeEndStatus },
        );
      }
      wire.leaseUntil.delete(name);
      return new HttpResponse(null, { status: 204 });
    }),
    // the WebSocket upgrade's headers are out of MSW's reach, so this one can't check the bearer
    execLink.addEventListener("connection", ({ client, params }) => {
      const name = String(params.name);
      const url = client.url;
      wire.execUrls.push(url.href);
      const argv = url.searchParams.getAll("cmd");
      const env = Object.fromEntries(
        url.searchParams.getAll("env").map((pair) => {
          const at = pair.indexOf("=");
          return [pair.slice(0, at), pair.slice(at + 1)];
        }),
      );
      const dir = url.searchParams.get("dir");
      wire.calls.push(`session ${name} ${dir ?? "-"} ${argv.join(" ")}`);
      wire.sessions.push({
        sprite: name,
        dir,
        argv,
        env,
        tty: url.searchParams.get("tty") === "true",
        detachable: url.searchParams.get("detachable") === "true",
        url: url.href,
      });
      wire.openSockets += 1;
      client.addEventListener("close", () => {
        wire.openSockets -= 1;
      });
      const exit = wire.sessionExit;
      if (exit) {
        // on separate ticks, as the live server sends them: sent in the close's tick, the output never arrives
        const frames =
          typeof exit.output === "string" ? [exit.output] : exit.output;
        frames.forEach((frame, i) => {
          setTimeout(
            () => client.send(new TextEncoder().encode(frame)),
            10 + 5 * i,
          );
        });
        setTimeout(
          () => client.close(exit.code === 0 ? 1000 : 1011, "process exited"),
          10 + 5 * Math.max(frames.length - 1, 0) + 10,
        );
      }
    }),
    http.post(`${SPRITES}/:name/checkpoint`, ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const name = String(params.name);
      wire.calls.push(`checkpoint ${name}`);
      checkpoints += 1;
      const time = "2026-10-29T00:00:00Z";
      // Sprites 2 closes the stream with an `info` line naming the id; Sprites 1 says it in `complete`
      const lines =
        wire.checkpointLines ??
        (spriteVersionOf(name) === "v2"
          ? [
              { type: "info", data: "Creating checkpoint...", time },
              { type: "info", data: `  ID: v${checkpoints}`, time },
            ]
          : [
              { type: "info", data: "Creating checkpoint...", time },
              {
                type: "complete",
                data: `Checkpoint v${checkpoints} created`,
                time,
              },
            ]);
      return new HttpResponse(
        `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
        { headers: { "content-type": "application/x-ndjson" } },
      );
    }),
    http.get(`${SPRITES}/:name`, ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const name = String(params.name);
      wire.calls.push(`get ${name}`);
      if (!VALID_NAME.test(name)) return invalidName();
      if (!wire.sprites.has(name)) {
        return HttpResponse.json({ error: "not found" }, { status: 404 });
      }
      const { labels, url_settings } = storedOf(name);
      return HttpResponse.json({
        id: `spr_${name}`,
        name,
        status: "warm",
        url: spriteUrlOf(name),
        labels,
        url_settings,
      });
    }),
    http.get(`${SPRITES}/:name/services`, ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const name = String(params.name);
      wire.calls.push(`services-list ${name}`);
      if (!wire.sprites.has(name)) {
        return HttpResponse.json({ error: "not found" }, { status: 404 });
      }
      return HttpResponse.json(
        [...(wire.services.get(name) ?? [])].map(([service, record]) => ({
          name: service,
          ...record,
          state: { name: service, status: "running", pid: 100 },
        })),
      );
    }),
    http.put(
      `${SPRITES}/:name/services/:service`,
      async ({ request, params }) => {
        if (!authorized(request, params.name))
          return new HttpResponse(null, { status: 401 });
        const name = String(params.name);
        const service = String(params.service);
        wire.calls.push(`service-create ${name} ${service}`);
        if (wire.hangs(`service-create ${name} ${service}`)) {
          return hang(request);
        }
        if (!wire.sprites.has(name)) {
          return HttpResponse.json({ error: "not found" }, { status: 404 });
        }
        if (wire.serviceStatus !== 200) {
          return HttpResponse.json(
            { error: "service refused" },
            { status: wire.serviceStatus },
          );
        }
        await wire.gate(`service-create ${name} ${service}`);
        const record = (await request.json()) as ServiceRecord;
        const services = wire.services.get(name) ?? new Map();
        services.set(service, record);
        wire.serviceTimes.push({
          call: `service-create ${name} ${service}`,
          at: Date.now(),
        });
        wire.services.set(name, services);
        // Sprites 2 streams back the sprite as stored (`SpriteEvent`), not the service's output
        const events =
          wire.serviceEvents?.(name, service) ??
          (spriteVersionOf(name) === "v2"
            ? [
                {
                  type: "sprite",
                  name,
                  ref: `test/${name}`,
                  url: spriteUrlOf(name),
                  services: Object.fromEntries(services),
                },
              ]
            : [
                { type: "started", timestamp: 1 },
                { type: "complete", timestamp: 2 },
              ]);
        return new HttpResponse(
          `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
          { headers: { "content-type": "application/x-ndjson" } },
        );
      },
    ),
    http.get(
      `${SPRITES}/:name/services/:service/logs`,
      ({ request, params }) => {
        if (!authorized(request, params.name))
          return new HttpResponse(null, { status: 401 });
        const name = String(params.name);
        const service = String(params.service);
        wire.calls.push(`service-logs ${name} ${service}`);
        const held = wire.serviceLogs?.(name, service) ?? [];
        let events: object[];
        if (spriteVersionOf(name) === "v2") {
          // this stub's Sprites 2 log is strings only: an object entry, a `stderr` one included, has no v2 form
          // here, and the read fails saying so rather than having it dropped
          const object = held.find((entry) => typeof entry !== "string");
          if (object) {
            return HttpResponse.json(
              {
                error: `the stub's Sprites 2 log takes strings only; it was given ${JSON.stringify(object)}`,
              },
              { status: 500 },
            );
          }
          // Sprites 2 sends each output entry as a `log` event, then a `logs_status`; past the refusal above,
          // every entry is a string
          events = [
            ...(held as string[]).map((data, i) => ({
              type: "log",
              service,
              stream: "stdout",
              data,
              at_ms: i + 1,
            })),
            { type: "logs_status", service, status: "complete" },
          ];
        } else {
          // Sprites 1 answers `?lines=N` with the log's last N entries: each newline-ended piece of output, on
          // `stdout` or `stderr`, is one, so is a piece with no newline, and so is an entry that is not output
          const pieces = (data: string) => [
            ...(data.match(/[^\n]*\n|[^\n]+$/g) ?? []),
          ];
          const lines = held.flatMap<object>((entry) =>
            typeof entry === "string"
              ? pieces(entry).map((data) => ({
                  type: "stdout",
                  data,
                  timestamp: 1,
                }))
              : entry.type === "stderr"
                ? pieces(String(entry.data)).map((data) => ({
                    type: "stderr",
                    data,
                    timestamp: 1,
                  }))
                : [entry],
          );
          const asked = new URL(request.url).searchParams.get("lines");
          events = asked === null ? lines : lines.slice(-Number(asked));
        }
        return new HttpResponse(
          events.map((e) => JSON.stringify(e)).join("\n"),
          { headers: { "content-type": "application/x-ndjson" } },
        );
      },
    ),
    http.get(`${SPRITES}/:name/services/:service`, ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const name = String(params.name);
      const service = String(params.service);
      wire.calls.push(`service-get ${name} ${service}`);
      wire.serviceTimes.push({
        call: `service-get ${name} ${service}`,
        at: Date.now(),
      });
      const record = wire.services.get(name)?.get(service);
      if (!record) {
        return HttpResponse.json(
          { error: { code: "service_not_found", message: "not found" } },
          { status: 404 },
        );
      }
      return HttpResponse.json({
        data: {
          ...record,
          runtime: wire.serviceRuntime?.(name, service) ?? { running: true },
        },
      });
    }),
    http.delete(`${SPRITES}/:name/services/:service`, ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const name = String(params.name);
      const service = String(params.service);
      wire.calls.push(`service-delete ${name} ${service}`);
      if (wire.serviceDeleteStatus !== 204) {
        return HttpResponse.json(
          { error: "upstream unavailable" },
          { status: wire.serviceDeleteStatus },
        );
      }
      if (!wire.services.get(name)?.delete(service)) {
        return HttpResponse.json(
          { error: "service not found" },
          { status: 404 },
        );
      }
      return new HttpResponse(null, { status: 204 });
    }),
    http.put(`${SPRITES}/:name`, async ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const name = String(params.name);
      wire.calls.push(`label ${name}`);
      if (wire.hangs(`label ${name}`)) return hang(request);
      if (!wire.sprites.has(name)) {
        return HttpResponse.json({ error: "not found" }, { status: 404 });
      }
      if (wire.updateStatus !== 200) {
        return HttpResponse.json(
          { error: "update failed" },
          { status: wire.updateStatus },
        );
      }
      const body = (await request.json()) as {
        labels?: string[];
        url_settings?: unknown;
      };
      if (wire.updateRefused(body)) {
        return HttpResponse.json({ error: "update refused" }, { status: 503 });
      }
      wire.updates.set(name, body);
      const before = storedOf(name);
      const after = {
        labels: body.labels ?? before.labels,
        url_settings: body.url_settings ?? before.url_settings,
      };
      wire.stored.set(name, after);
      return HttpResponse.json({
        id: `spr_${name}`,
        name,
        status: "cold",
        ...after,
      });
    }),
    http.delete(`${SPRITES}/:name`, ({ request, params }) => {
      if (!authorized(request, params.name))
        return new HttpResponse(null, { status: 401 });
      const name = String(params.name);
      wire.calls.push(`delete ${name}`);
      if (wire.deleteStatus !== 204) {
        return HttpResponse.json(
          { error: "upstream unavailable" },
          { status: wire.deleteStatus },
        );
      }
      if (!wire.sprites.delete(name)) {
        return HttpResponse.json({ error: "not found" }, { status: 404 });
      }
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return wire;
}

export type SpritesWire = ReturnType<typeof stubSprites>;
