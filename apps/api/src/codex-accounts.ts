import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { codexAccounts, type Db, environments, events, runs } from "@sky/db";
import type {
  AgentId,
  CodexAccountCheck,
  CodexAccountDisconnected,
  CodexAccountName,
  CodexAccountStatus,
  CodexAccountSummary,
  CodexDeviceLoginPoll,
  CodexDeviceLoginStart,
} from "@sky/shared";
import { and, asc, eq, gte, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Config } from "./config.js";
import { codexAccountAad, open, type Sealed, seal } from "./crypto.js";
import { type KnownSecrets, redact } from "./redact.js";

// A reconnect may reuse a name. Only resume sessions tied to this connection.
export function canResumeCodexSubscription(
  db: Db,
  agentId: AgentId,
  sessionId: string,
  name: string,
  connectedAt: string,
): boolean {
  return !!db
    .select({ id: events.id })
    .from(events)
    .innerJoin(runs, eq(events.runId, runs.id))
    .where(
      and(
        eq(runs.agentId, agentId),
        eq(runs.codexAuth, `chatgpt:${name}`),
        gte(runs.createdAt, connectedAt),
        eq(events.type, "run.started"),
        sql`json_extract(${events.payload}, '$.sessionId') = ${sessionId}`,
      ),
    )
    .get();
}

/** Pinned Codex version spoken in control-plane `initialize`. */
const CODEX_CLIENT_VERSION = "0.172.0";
/** How long a fresh device-code challenge waits before expiring if unused. */
const DEFAULT_DEVICE_LOGIN_TTL_MS = 15 * 60_000;
/** Suggested client poll interval for device sign-in. */
const DEVICE_LOGIN_POLL_INTERVAL_SECONDS = 5;
/** Access tokens expiring within this window are proactively refreshed before launch/use. */
const REFRESH_SKEW_MS = 5 * 60_000;
/** Timeout for short control-plane JSON-RPC calls (`initialize`, `account/read`, `account/login/start`). */
const RPC_TIMEOUT_MS = 30_000;

/** Error codes thrown by the Codex account service, mapped cleanly to HTTP and run errors. */
export type CodexAccountErrorCode =
  | "codex_account_missing"
  | "codex_account_revoked"
  | "codex_account_expired"
  | "codex_account_limited"
  | "codex_bin_missing"
  | "codex_unsupported_flow"
  | "codex_auth_failed";

export class CodexAccountError extends Error {
  constructor(
    readonly code: CodexAccountErrorCode,
    message: string,
    readonly httpStatus: 404 | 409 | 502 = 409,
  ) {
    super(message);
  }
}

/** Sealed JSON stored in `codex_accounts.ciphertext`. Never leaves the control plane. */
type StoredCodexAuthBundle = {
  /** Official Codex managed `auth.json` object, including refresh token; never sent to sprites. */
  authJson: Record<string, unknown>;
  accessToken: string;
  chatgptAccountId: string;
  accessTokenExpiresAt: string | null;
};

/** Ephemeral token material returned to a runner for its bound ChatGPT account. Never includes a refresh token. */
export type IssuedChatgptToken = {
  accountName: CodexAccountName;
  accessToken: string;
  chatgptAccountId: string;
  chatgptPlanType: string;
  tokenFingerprint: string;
  refreshed: boolean;
  limitsVerified?: boolean;
};

const sha256Hex = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Minimal clean env for control-plane managed Codex processes: no Sky secrets, no ambient API keys, isolated HOME/CODEX_HOME. */
function managedEnv(dir: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    HOME: dir,
    CODEX_HOME: dir,
  };
  for (const key of [
    "PATH",
    "TZ",
    "LANG",
    "LC_ALL",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
  ]) {
    const val = process.env[key];
    if (val !== undefined) out[key] = val;
  }
  return out;
}

/** Decodes an unverified JWT payload object for claim metadata (`exp`, `chatgpt_account_id`, `chatgpt_plan_type`, `email`). */
function decodeJwtPayload(
  jwt: string | undefined,
): Record<string, unknown> | undefined {
  if (!jwt) return undefined;
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    );
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isoFromUnixSeconds(seconds: unknown): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
    return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

type ParsedAuthFile = {
  authJson: Record<string, unknown>;
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  chatgptAccountId: string | null;
  chatgptUserId: string | null;
  email: string | null;
  planType: string | null;
  accessTokenExpiresAt: string | null;
};

/** Parses Codex's managed `auth.json` file written inside an isolated control-plane temp directory. */
function parseManagedAuthFile(rawText: string): ParsedAuthFile {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    throw new CodexAccountError(
      "codex_auth_failed",
      "Codex managed sign-in wrote an unreadable auth.json file",
      502,
    );
  }
  if (!isRecord(raw)) {
    throw new CodexAccountError(
      "codex_auth_failed",
      "Codex managed sign-in wrote a non-object auth.json file",
      502,
    );
  }
  const tokens = isRecord(raw.tokens) ? raw.tokens : {};
  const accessToken =
    typeof tokens.access_token === "string" && tokens.access_token.length > 0
      ? tokens.access_token
      : "";
  if (!accessToken) {
    throw new CodexAccountError(
      "codex_auth_failed",
      "Codex managed sign-in did not produce an access token",
      502,
    );
  }
  const refreshToken =
    typeof tokens.refresh_token === "string" && tokens.refresh_token.length > 0
      ? tokens.refresh_token
      : null;
  const idToken =
    typeof tokens.id_token === "string" && tokens.id_token.length > 0
      ? tokens.id_token
      : null;
  const accessClaims = decodeJwtPayload(accessToken);
  const idClaims = decodeJwtPayload(idToken ?? undefined);
  const authClaim =
    (accessClaims && isRecord(accessClaims["https://api.openai.com/auth"])
      ? accessClaims["https://api.openai.com/auth"]
      : undefined) ??
    (idClaims && isRecord(idClaims["https://api.openai.com/auth"])
      ? idClaims["https://api.openai.com/auth"]
      : undefined);
  const profileClaim =
    (accessClaims && isRecord(accessClaims["https://api.openai.com/profile"])
      ? accessClaims["https://api.openai.com/profile"]
      : undefined) ??
    (idClaims && isRecord(idClaims["https://api.openai.com/profile"])
      ? idClaims["https://api.openai.com/profile"]
      : undefined);
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const chatgptAccountId =
    str(tokens.account_id) ?? str(authClaim?.chatgpt_account_id);
  const chatgptUserId = str(authClaim?.chatgpt_user_id);
  const planType = str(authClaim?.chatgpt_plan_type);
  const email = str(profileClaim?.email) ?? str(idClaims?.email);
  const accessTokenExpiresAt = isoFromUnixSeconds(accessClaims?.exp);
  return {
    authJson: raw,
    accessToken,
    refreshToken,
    idToken,
    chatgptAccountId,
    chatgptUserId,
    email,
    planType,
    accessTokenExpiresAt,
  };
}

/** Registers every secret token inside a managed auth bundle with `KnownSecrets` for redaction. */
function registerBundleSecrets(
  known: KnownSecrets,
  name: string,
  nonceHex: string,
  bundle: StoredCodexAuthBundle,
): void {
  const prefix = `codex-account:${name}:${nonceHex}`;
  known.add(`${prefix}:access`, bundle.accessToken);
  const tokens = isRecord(bundle.authJson.tokens) ? bundle.authJson.tokens : {};
  if (typeof tokens.refresh_token === "string") {
    known.add(`${prefix}:refresh`, tokens.refresh_token);
  }
  if (typeof tokens.id_token === "string") {
    known.add(`${prefix}:id`, tokens.id_token);
  }
}

const sealedOf = (row: {
  ciphertext: Buffer | null;
  nonce: Buffer | null;
  keyVersion: number | null;
}): Sealed | null => {
  if (!row.ciphertext || !row.nonce || row.keyVersion === null) return null;
  return {
    ciphertext: row.ciphertext,
    nonce: row.nonce,
    keyVersion: row.keyVersion,
  };
};

/** Registers all stored encrypted Codex account tokens in `KnownSecrets` at server boot. */
export function registerStoredCodexSecrets(
  db: Db,
  key: Buffer,
  known: KnownSecrets,
): void {
  const rows = db
    .select()
    .from(codexAccounts)
    .where(isNotNull(codexAccounts.ciphertext))
    .all();
  for (const row of rows) {
    const sealed = sealedOf(row);
    if (!sealed) continue;
    try {
      const bundle = JSON.parse(
        open(key, sealed, codexAccountAad(row.name)),
      ) as StoredCodexAuthBundle;
      registerBundleSecrets(
        known,
        row.name,
        sealed.nonce.toString("hex"),
        bundle,
      );
    } catch {
      // corrupt row will fail cleanly when accessed
    }
  }
}

class ControlRpcError extends Error {
  constructor(
    readonly rpcCode: number | undefined,
    message: string,
  ) {
    super(message);
  }
}

/** Minimal JSON-RPC client for a short-lived control-plane `codex app-server` subprocess. */
class ManagedCodexProcess {
  onNotification: (method: string, params: unknown) => void = () => {};
  readonly exited: Promise<string>;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private stderr = "";
  private closed = false;

  constructor(private readonly child: ChildProcess) {
    this.exited = new Promise((resolveExit) => {
      const done = (detail: string) => {
        const error = `${detail}${this.stderr ? `: ${this.stderr.slice(-500).trim()}` : ""}`;
        for (const p of this.pending.values()) p.reject(new Error(error));
        this.pending.clear();
        resolveExit(error);
      };
      child.once("exit", (code, signal) =>
        done(`codex app-server exited (${code ?? signal ?? "unknown"})`),
      );
      child.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") {
          const missing = new CodexAccountError(
            "codex_bin_missing",
            "pinned Codex CLI executable was not found on the control plane; set SKY_CODEX_BIN or install @openai/codex@0.172.0",
            502,
          );
          for (const p of this.pending.values()) p.reject(missing);
          this.pending.clear();
          resolveExit(missing.message);
          return;
        }
        done(err.message);
      });
      child.stdin?.on("error", (err) => done(`stdin: ${err.message}`));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4_000);
    });
    if (child.stdout) {
      createInterface({
        input: child.stdout,
        crlfDelay: Number.POSITIVE_INFINITY,
      }).on("line", (line) => this.receive(line));
    }
  }

  request(
    method: string,
    params?: unknown,
    timeoutMs = RPC_TIMEOUT_MS,
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `codex app-server timed out answering ${method} after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      if (!this.child.stdin?.writable) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`codex app-server stdin closed before ${method}`));
        return;
      }
      this.child.stdin.write(
        `${JSON.stringify({ id, method, ...(params !== undefined && { params }) })}\n`,
      );
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.child.stdin?.writable) return;
    this.child.stdin.write(
      `${JSON.stringify({ method, ...(params !== undefined && { params }) })}\n`,
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.stdin?.end();
    this.child.kill("SIGTERM");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 3_000);
    await this.exited.catch(() => {});
    clearTimeout(timer);
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let msg: {
      id?: number | string;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === undefined) {
      const p =
        typeof msg.id === "number" ? this.pending.get(msg.id) : undefined;
      if (!p) return;
      this.pending.delete(msg.id as number);
      if (msg.error) {
        p.reject(
          new ControlRpcError(
            msg.error.code,
            msg.error.message ?? `RPC error ${msg.error.code ?? ""}`,
          ),
        );
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (msg.id === undefined) {
      this.onNotification(msg.method, msg.params);
      return;
    }
    // Control plane does not expect interactive server requests during managed login/refresh
    if (this.child.stdin?.writable) {
      this.child.stdin.write(
        `${JSON.stringify({
          id: msg.id,
          error: {
            code: -32601,
            message: `control plane does not serve ${msg.method}`,
          },
        })}\n`,
      );
    }
  }
}

const DeviceCodeStartResponse = z.looseObject({
  type: z.literal("chatgptDeviceCode"),
  loginId: z.string().min(1),
  verificationUrl: z.url({ protocol: /^https?$/ }),
  userCode: z.string().min(1),
});

const LoginCompletedNotification = z.looseObject({
  loginId: z.string().nullable().optional(),
  success: z.boolean(),
  error: z.string().nullable().optional(),
});

const GetAccountResponseSchema = z.looseObject({
  account: z
    .discriminatedUnion("type", [
      z.looseObject({
        type: z.literal("chatgpt"),
        email: z.string().nullable().optional(),
        planType: z.string().min(1),
        workspaceName: z.string().nullable().optional(),
      }),
      z.looseObject({ type: z.literal("apiKey") }),
      z.looseObject({ type: z.literal("amazonBedrock") }),
      z.looseObject({ type: z.literal("gcp") }),
    ])
    .nullable(),
  userId: z.string().nullable().optional(),
  workspaceRouting: z
    .looseObject({ chatgptAccountId: z.string().min(1) })
    .nullable()
    .optional(),
});

const RateLimitWindowSchema = z.looseObject({
  usedPercent: z.number(),
  resetsAt: z.number().nullable().optional(),
});

const RateLimitsResponseSchema = z.looseObject({
  ordinaryUsageAllowed: z.boolean().nullable().optional(),
  rateLimits: z
    .looseObject({
      primary: RateLimitWindowSchema.nullable().optional(),
      secondary: RateLimitWindowSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
});

const REVOKED_PATTERN =
  /revoked|invalid_grant|refresh_token_reused|refresh_token_invalidated|token_revoked|account_deactivated|unauthorized|\b401\b/i;
const EXPIRED_PATTERN = /expired|session.?expired|refresh_token_expired/i;

type PendingDeviceLogin = {
  sessionId: string;
  name: CodexAccountName;
  codexLoginId: string;
  tempDir: string;
  proc: ManagedCodexProcess;
  intervalSeconds: number;
  expiresAt: Date;
  timer: NodeJS.Timeout;
  outcome:
    | { status: "pending" }
    | { status: "connected"; account: CodexAccountSummary }
    | { status: "failed"; error: string }
    | { status: "expired"; error: string };
  cleaned: boolean;
};

export type CodexAccountServiceDeps = {
  db: Db;
  config: Pick<
    Config,
    "secretEncryptionKey" | "codexBin" | "codexChatgptBaseUrl"
  >;
  secrets: KnownSecrets;
  log: (line: string) => void;
  /** Override clock for tests. */
  now?: () => Date;
  /** Override device login TTL for tests. */
  deviceLoginTtlMs?: number;
  /** Override RPC timeout for tests. */
  rpcTimeoutMs?: number;
};

export type CodexAccountService = ReturnType<typeof createCodexAccountService>;

/**
 * Trusted control-plane manager for named ChatGPT Codex subscriptions.
 *
 * Uses official pinned `codex app-server` managed sign-in (`chatgptDeviceCode`) and managed refresh
 * (`account/read { refreshToken: true }`) inside short-lived `0700` temp directories that are wiped
 * immediately after sealing tokens with AES-256-GCM into `codex_accounts`. Refresh tokens never leave
 * this control plane.
 */
export function createCodexAccountService(deps: CodexAccountServiceDeps) {
  const { db, config, secrets, log } = deps;
  const now = deps.now ?? (() => new Date());
  const deviceLoginTtlMs = deps.deviceLoginTtlMs ?? DEFAULT_DEVICE_LOGIN_TTL_MS;
  const rpcTimeoutMs = deps.rpcTimeoutMs ?? RPC_TIMEOUT_MS;

  /** Active pending device logins keyed by unguessable `sessionId` confined to the initiating admin. */
  const pendingLogins = new Map<string, PendingDeviceLogin>();
  const starting = new Map<string, symbol>();
  let closed = false;
  function forgetLogin(entry: PendingDeviceLogin) {
    clearTimeout(entry.timer);
    pendingLogins.delete(entry.sessionId);
  }
  /** Per-account single-flight serialization map so concurrent refreshes never race or reuse a rotated refresh token. */
  const inFlightRefresh = new Map<string, Promise<IssuedChatgptToken>>();
  /** Bumped on disconnect/connect so an in-flight refresh can never resurrect a disconnected account. */
  const generations = new Map<string, number>();

  const bumpGeneration = (name: string) => {
    const next = (generations.get(name) ?? 0) + 1;
    generations.set(name, next);
    inFlightRefresh.delete(name);
    return next;
  };
  const generationOf = (name: string) => generations.get(name) ?? 0;

  const spawnManaged = (dir: string): ManagedCodexProcess => {
    const args = [
      "-c",
      'cli_auth_credentials_store="file"',
      "-c",
      'model_provider="openai"',
      "-c",
      'forced_login_method="chatgpt"',
      "-c",
      `chatgpt_base_url=${JSON.stringify(config.codexChatgptBaseUrl)}`,
      "app-server",
    ];
    const child = spawn(config.codexBin, args, {
      cwd: dir,
      env: managedEnv(dir),
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new ManagedCodexProcess(child);
  };

  const initializeManaged = async (proc: ManagedCodexProcess) => {
    await proc.request(
      "initialize",
      {
        clientInfo: {
          name: "sky-control-plane",
          title: "Sky Control Plane",
          version: CODEX_CLIENT_VERSION,
        },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
      rpcTimeoutMs,
    );
    proc.notify("initialized");
  };

  const cleanupLogin = async (
    entry: PendingDeviceLogin,
    sendCancel = false,
  ) => {
    if (entry.cleaned) return;
    entry.cleaned = true;
    clearTimeout(entry.timer);
    // Leave terminal results long enough for a final poll, even on expiry.
    if (pendingLogins.get(entry.sessionId) === entry) {
      entry.timer = setTimeout(
        () => forgetLogin(entry),
        Math.min(deviceLoginTtlMs, 60_000),
      );
      entry.timer.unref();
    }
    if (sendCancel) {
      await entry.proc
        .request("account/login/cancel", { loginId: entry.codexLoginId }, 5_000)
        .catch(() => {});
    }
    await entry.proc.close().catch(() => {});
    rmSync(entry.tempDir, { recursive: true, force: true });
  };

  const boundEnvs = (name: string) =>
    db
      .select({ id: environments.id, name: environments.name })
      .from(environments)
      .where(eq(environments.codexAccount, name))
      .orderBy(asc(environments.createdAt), asc(sql`rowid`))
      .all();

  const presentRow = (
    row: typeof codexAccounts.$inferSelect,
  ): CodexAccountSummary => {
    const currentNow = now();
    const activeLimit =
      row.limitedUntil && Date.parse(row.limitedUntil) > currentNow.getTime()
        ? row.limitedUntil
        : null;
    return {
      name: row.name as CodexAccountName,
      status: row.status as CodexAccountStatus,
      statusReason: row.statusReason ?? null,
      chatgptAccountId: row.chatgptAccountId,
      email: row.email ?? null,
      planType: row.planType,
      workspaceName: row.workspaceName ?? null,
      accessTokenExpiresAt: row.accessTokenExpiresAt ?? null,
      limitedUntil: activeLimit,
      limitReason: activeLimit ? (row.limitReason ?? null) : null,
      connectedAt: row.connectedAt,
      lastCheckedAt: row.lastCheckedAt ?? null,
      lastRefreshedAt: row.lastRefreshedAt ?? null,
      environments: boundEnvs(row.name),
    };
  };

  /** Lists all stored Codex accounts with safe metadata only (never tokens or active device codes). */
  function list(): CodexAccountSummary[] {
    const rows = db
      .select()
      .from(codexAccounts)
      .orderBy(asc(codexAccounts.name))
      .all();
    return rows.map(presentRow);
  }

  /** Gets one stored Codex account's safe metadata, or undefined if not connected. */
  function get(name: string): CodexAccountSummary | undefined {
    const row = db
      .select()
      .from(codexAccounts)
      .where(eq(codexAccounts.name, name))
      .get();
    return row ? presentRow(row) : undefined;
  }

  /**
   * Starts a fresh official Codex device-code sign-in for named account `name`.
   * Returns the device challenge strictly to the initiating admin; never logs or persists the user code.
   */
  async function startLogin(
    name: CodexAccountName,
  ): Promise<CodexDeviceLoginStart> {
    if (closed || starting.has(name)) {
      throw new CodexAccountError(
        "codex_auth_failed",
        "Codex sign-in is already starting or Sky is shutting down",
        409,
      );
    }
    const reservation = Symbol();
    starting.set(name, reservation);
    try {
      return await beginLogin(name, reservation);
    } finally {
      if (starting.get(name) === reservation) starting.delete(name);
    }
  }

  async function beginLogin(
    name: CodexAccountName,
    reservation: symbol,
  ): Promise<CodexDeviceLoginStart> {
    const assertCurrent = () => {
      if (starting.get(name) !== reservation) {
        throw new CodexAccountError(
          "codex_auth_failed",
          "Codex sign-in was canceled",
          409,
        );
      }
    };
    for (const existing of pendingLogins.values()) {
      if (existing.name === name) {
        forgetLogin(existing);
        await cleanupLogin(existing, true);
        assertCurrent();
      }
    }

    const tempDir = mkdtempSync(join(tmpdir(), "sky-codex-login-"));
    chmodSync(tempDir, 0o700);
    const proc = spawnManaged(tempDir);
    // readline can deliver completion in the same chunk as the start response,
    // before the await below resumes. Keep it until the login ID is known.
    const early: unknown[] = [];
    proc.onNotification = (method, params) => {
      if (method === "account/login/completed") early.push(params);
    };
    let started: z.infer<typeof DeviceCodeStartResponse>;
    try {
      await initializeManaged(proc);
      assertCurrent();
      const raw = await proc.request(
        "account/login/start",
        { type: "chatgptDeviceCode" },
        rpcTimeoutMs,
      );
      const parsed = DeviceCodeStartResponse.safeParse(raw);
      if (!parsed.success) {
        throw new CodexAccountError(
          "codex_unsupported_flow",
          `pinned Codex app-server does not support official chatgptDeviceCode login (unexpected response from account/login/start)`,
          502,
        );
      }
      assertCurrent();
      started = parsed.data;
    } catch (err) {
      await proc.close().catch(() => {});
      rmSync(tempDir, { recursive: true, force: true });
      if (err instanceof CodexAccountError) throw err;
      if (err instanceof ControlRpcError && err.rpcCode === -32601) {
        throw new CodexAccountError(
          "codex_unsupported_flow",
          "pinned Codex app-server does not support account/login/start (chatgptDeviceCode)",
          502,
        );
      }
      throw new CodexAccountError(
        "codex_auth_failed",
        `could not start Codex device sign-in: ${redact(err instanceof Error ? err.message : String(err), secrets.values())}`,
        502,
      );
    }

    const sessionId = `clg_${randomBytes(18).toString("base64url")}`;
    const expiresAt = new Date(now().getTime() + deviceLoginTtlMs);
    const entry: PendingDeviceLogin = {
      sessionId,
      name,
      codexLoginId: started.loginId,
      tempDir,
      proc,
      intervalSeconds: DEVICE_LOGIN_POLL_INTERVAL_SECONDS,
      expiresAt,
      outcome: { status: "pending" },
      cleaned: false,
      timer: setTimeout(() => {
        if (entry.outcome.status === "pending") {
          entry.outcome = {
            status: "expired",
            error: "device sign-in expired; start a new sign-in",
          };
          void cleanupLogin(entry, true);
        }
      }, deviceLoginTtlMs),
    };
    entry.timer.unref();
    pendingLogins.set(sessionId, entry);

    let finishing = false;
    const finalizeLogin = async (
      note: z.infer<typeof LoginCompletedNotification>,
    ) => {
      if (finishing || entry.cleaned || entry.outcome.status !== "pending")
        return;
      finishing = true;
      if (!note.success) {
        const reason = redact(
          note.error ?? "Codex device sign-in did not complete",
          secrets.values(),
        );
        entry.outcome = { status: "failed", error: reason };
        await cleanupLogin(entry, false);
        return;
      }
      try {
        const readRaw = await proc.request(
          "account/read",
          { refreshToken: false },
          rpcTimeoutMs,
        );
        if (
          entry.cleaned ||
          pendingLogins.get(sessionId) !== entry ||
          entry.outcome.status !== "pending" ||
          now() >= expiresAt
        )
          return;
        const read = GetAccountResponseSchema.parse(readRaw);
        if (read.account?.type !== "chatgpt") {
          throw new CodexAccountError(
            "codex_auth_failed",
            `Codex sign-in returned ${read.account?.type ?? "no"} account instead of a ChatGPT subscription`,
            502,
          );
        }
        const authPath = join(tempDir, "auth.json");
        const parsedAuth = parseManagedAuthFile(readFileSync(authPath, "utf8"));
        const chatgptAccountId =
          read.workspaceRouting?.chatgptAccountId ??
          parsedAuth.chatgptAccountId;
        if (!chatgptAccountId) {
          throw new CodexAccountError(
            "codex_auth_failed",
            "Codex sign-in did not return a ChatGPT account identifier",
            502,
          );
        }
        const bundle: StoredCodexAuthBundle = {
          authJson: parsedAuth.authJson,
          accessToken: parsedAuth.accessToken,
          chatgptAccountId,
          accessTokenExpiresAt: parsedAuth.accessTokenExpiresAt,
        };
        const sealed = seal(
          config.secretEncryptionKey,
          JSON.stringify(bundle),
          codexAccountAad(name),
        );
        registerBundleSecrets(
          secrets,
          name,
          sealed.nonce.toString("hex"),
          bundle,
        );
        const ts = now().toISOString();
        bumpGeneration(name);
        const fields = {
          status: "connected" as const,
          statusReason: null,
          chatgptAccountId,
          chatgptUserId: read.userId ?? parsedAuth.chatgptUserId ?? null,
          email: read.account.email ?? parsedAuth.email ?? null,
          // Trust the actual plan returned by Codex/OpenAI
          planType: read.account.planType || parsedAuth.planType || "unknown",
          workspaceName: read.account.workspaceName ?? null,
          accessTokenExpiresAt: parsedAuth.accessTokenExpiresAt,
          limitedUntil: null,
          limitReason: null,
          ...sealed,
          connectedAt: ts,
          lastCheckedAt: ts,
          lastRefreshedAt: ts,
          updatedAt: ts,
        };
        const row = db
          .insert(codexAccounts)
          .values({ name, ...fields })
          .onConflictDoUpdate({
            target: codexAccounts.name,
            set: fields,
          })
          .returning()
          .get();
        entry.outcome = { status: "connected", account: presentRow(row) };
        log(
          `connected Codex ChatGPT account ${name} (plan=${fields.planType})`,
        );
      } catch (err) {
        const message = redact(
          err instanceof Error ? err.message : String(err),
          secrets.values(),
        );
        entry.outcome = { status: "failed", error: message };
      } finally {
        await cleanupLogin(entry, false);
      }
    };

    proc.onNotification = (method, params) => {
      if (method !== "account/login/completed") return;
      const parsed = LoginCompletedNotification.safeParse(params);
      if (!parsed.success) return;
      if (
        parsed.data.loginId !== undefined &&
        parsed.data.loginId !== null &&
        parsed.data.loginId !== started.loginId
      ) {
        return;
      }
      void finalizeLogin(parsed.data);
    };

    for (const params of early)
      proc.onNotification("account/login/completed", params);
    early.length = 0;

    void proc.exited.then((detail) => {
      if (entry.outcome.status === "pending" && !entry.cleaned) {
        entry.outcome = {
          status: "failed",
          error: redact(detail, secrets.values()),
        };
        void cleanupLogin(entry, false);
      }
    });

    log(`started Codex device sign-in for account ${name}`);
    return {
      loginId: sessionId,
      name,
      verificationUrl: started.verificationUrl,
      userCode: started.userCode,
      intervalSeconds: entry.intervalSeconds,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * Polls a pending device sign-in started by the initiating admin; never repeats the user code.
   * Returns undefined when `loginId` does not match an active sign-in for `name`.
   */
  async function pollLogin(
    name: CodexAccountName,
    loginId: string,
  ): Promise<CodexDeviceLoginPoll | undefined> {
    const entry = pendingLogins.get(loginId);
    if (!entry || entry.name !== name) return undefined;
    if (
      entry.outcome.status === "pending" &&
      now().getTime() >= entry.expiresAt.getTime()
    ) {
      entry.outcome = {
        status: "expired",
        error: "device sign-in expired; start a new sign-in",
      };
      await cleanupLogin(entry, true);
    }
    if (entry.outcome.status === "pending") {
      return {
        status: "pending",
        intervalSeconds: entry.intervalSeconds,
        expiresAt: entry.expiresAt.toISOString(),
      };
    }
    forgetLogin(entry);
    return entry.outcome;
  }

  /** Cancels a pending device sign-in for `name`, closing its managed app-server and wiping temp files. */
  async function cancelLogin(
    name: CodexAccountName,
    loginId: string,
  ): Promise<boolean> {
    const entry = pendingLogins.get(loginId);
    if (!entry || entry.name !== name) return false;
    forgetLogin(entry);
    await cleanupLogin(entry, true);
    return true;
  }

  /** Marks an account revoked and wipes its encrypted token material immediately. */
  function markRevoked(name: string, reason: string): void {
    const ts = now().toISOString();
    const safeReason = redact(reason, secrets.values()).slice(0, 500);
    db.update(codexAccounts)
      .set({
        status: "revoked",
        statusReason: safeReason,
        accessTokenExpiresAt: null,
        ciphertext: null,
        nonce: null,
        keyVersion: null,
        lastCheckedAt: ts,
        updatedAt: ts,
      })
      .where(eq(codexAccounts.name, name))
      .run();
  }

  /** Marks an account expired with a safe redacted reason. */
  function markExpired(name: string, reason: string): void {
    const ts = now().toISOString();
    const safeReason = redact(reason, secrets.values()).slice(0, 500);
    db.update(codexAccounts)
      .set({
        status: "expired",
        statusReason: safeReason,
        lastCheckedAt: ts,
        updatedAt: ts,
      })
      .where(eq(codexAccounts.name, name))
      .run();
  }

  /** Records a usage/rate limit on a ChatGPT account (no automatic cycling to other accounts). */
  function recordLimit(name: string, limitedUntil: Date, reason: string): void {
    const ts = now().toISOString();
    const safeReason = redact(reason, secrets.values()).slice(0, 300);
    db.update(codexAccounts)
      .set({
        limitedUntil: limitedUntil.toISOString(),
        limitReason: safeReason,
        updatedAt: ts,
      })
      .where(eq(codexAccounts.name, name))
      .run();
  }

  function clearLimit(name: string): void {
    const ts = now().toISOString();
    db.update(codexAccounts)
      .set({
        limitedUntil: null,
        limitReason: null,
        updatedAt: ts,
      })
      .where(eq(codexAccounts.name, name))
      .run();
  }

  const readStoredBundle = (
    row: typeof codexAccounts.$inferSelect,
  ): StoredCodexAuthBundle => {
    const sealed = sealedOf(row);
    if (!sealed) {
      throw new CodexAccountError(
        "codex_account_revoked",
        `Codex ChatGPT account "${row.name}" has no stored credentials (revoked); reconnect with sky codex-accounts connect ${row.name}`,
        409,
      );
    }
    try {
      return JSON.parse(
        open(config.secretEncryptionKey, sealed, codexAccountAad(row.name)),
      ) as StoredCodexAuthBundle;
    } catch {
      throw new CodexAccountError(
        "codex_auth_failed",
        `stored credentials for Codex ChatGPT account "${row.name}" could not be decrypted; reconnect with sky codex-accounts connect ${row.name}`,
        502,
      );
    }
  };

  const isExpiringSoon = (expiresAt: string | null): boolean => {
    if (!expiresAt) return false;
    const ms = Date.parse(expiresAt);
    return Number.isFinite(ms) && ms <= now().getTime() + REFRESH_SKEW_MS;
  };

  /**
   * Serialized managed refresh for one named account.
   *
   * Runs official `codex app-server` `account/read { refreshToken: true }` in a short-lived `0700`
   * temp dir, persists any rotated refresh/access tokens back to SQLite under AES-256-GCM, and
   * immediately deletes the temp dir. Concurrent callers for the same account share one in-flight call.
   */
  async function performSerializedRefresh(
    name: CodexAccountName,
  ): Promise<IssuedChatgptToken> {
    const existing = inFlightRefresh.get(name);
    if (existing) return existing;

    // Runner renewals have nine seconds including transport and process cleanup.
    // The optional usage lookup must never consume the remaining renewal budget.
    const usageDeadline = performance.now() + 5_000;
    const gen = generationOf(name);
    const assertCurrent = () => {
      if (generationOf(name) !== gen) {
        throw new CodexAccountError(
          "codex_account_missing",
          "The Codex connection changed during renewal. Check the current connection.",
          409,
        );
      }
    };
    const task = (async (): Promise<IssuedChatgptToken> => {
      const row = db
        .select()
        .from(codexAccounts)
        .where(eq(codexAccounts.name, name))
        .get();
      if (!row) {
        throw new CodexAccountError(
          "codex_account_missing",
          `Codex ChatGPT account "${name}" is not connected; connect it with sky codex-accounts connect ${name}`,
          404,
        );
      }
      if (row.status === "revoked") {
        throw new CodexAccountError(
          "codex_account_revoked",
          `Codex ChatGPT account "${name}" was revoked${row.statusReason ? ` (${row.statusReason})` : ""}; reconnect with sky codex-accounts connect ${name}`,
          409,
        );
      }
      const bundle = readStoredBundle(row);
      const tempDir = mkdtempSync(join(tmpdir(), "sky-codex-refresh-"));
      chmodSync(tempDir, 0o700);
      const authPath = join(tempDir, "auth.json");
      writeFileSync(authPath, JSON.stringify(bundle.authJson), { mode: 0o600 });
      const proc = spawnManaged(tempDir);
      try {
        await initializeManaged(proc);
        let readRaw: unknown;
        try {
          readRaw = await proc.request(
            "account/read",
            { refreshToken: true },
            rpcTimeoutMs,
          );
        } catch (err) {
          if (err instanceof CodexAccountError) throw err;
          assertCurrent();
          const rawMsg = err instanceof Error ? err.message : String(err);
          if (REVOKED_PATTERN.test(rawMsg)) {
            markRevoked(name, rawMsg);
            throw new CodexAccountError(
              "codex_account_revoked",
              `Codex ChatGPT account "${name}" was revoked or rejected during renewal (${redact(rawMsg, secrets.values())}); reconnect with sky codex-accounts connect ${name}`,
              409,
            );
          }
          if (EXPIRED_PATTERN.test(rawMsg)) {
            markExpired(name, rawMsg);
            throw new CodexAccountError(
              "codex_account_expired",
              `Codex ChatGPT account "${name}" has expired (${redact(rawMsg, secrets.values())}); reconnect with sky codex-accounts connect ${name}`,
              409,
            );
          }
          throw new CodexAccountError(
            "codex_auth_failed",
            `failed to refresh Codex ChatGPT account "${name}": ${redact(rawMsg, secrets.values())}`,
            502,
          );
        }
        assertCurrent();
        const read = GetAccountResponseSchema.parse(readRaw);
        if (read.account === null) {
          markRevoked(name, "account/read returned no signed-in account");
          throw new CodexAccountError(
            "codex_account_revoked",
            `Codex ChatGPT account "${name}" is no longer signed in (revoked); reconnect with sky codex-accounts connect ${name}`,
            409,
          );
        }
        if (read.account.type !== "chatgpt") {
          markRevoked(
            name,
            `account/read returned ${read.account.type} instead of chatgpt`,
          );
          throw new CodexAccountError(
            "codex_account_revoked",
            `Codex ChatGPT account "${name}" did not return ChatGPT auth; reconnect with sky codex-accounts connect ${name}`,
            409,
          );
        }
        const updatedAuth = parseManagedAuthFile(
          readFileSync(authPath, "utf8"),
        );
        const chatgptAccountId =
          read.workspaceRouting?.chatgptAccountId ??
          updatedAuth.chatgptAccountId ??
          row.chatgptAccountId;
        const planType =
          read.account.planType || updatedAuth.planType || row.planType;
        let limitsVerified = false;
        let detectedLimitUntil: string | null = null;
        let detectedLimitReason: string | null = null;
        // A live check may join a runner's renewal. Read the windows once for both.
        try {
          const remaining = Math.min(
            2_000,
            Math.floor(usageDeadline - performance.now()),
          );
          if (remaining <= 0)
            throw new Error("No time left for the optional usage check");
          const response = RateLimitsResponseSchema.safeParse(
            await proc.request("account/rateLimits/read", {}, remaining),
          );
          if (response.success) {
            const { ordinaryUsageAllowed, rateLimits } = response.data;
            const windows = [rateLimits?.primary, rateLimits?.secondary];
            limitsVerified =
              ordinaryUsageAllowed != null || windows.some(Boolean);
            const current = now().getTime();
            const fallback = current + 15 * 60_000;
            const deadlines = windows.flatMap((window) => {
              if (!window || window.usedPercent < 100) return [];
              const reset = Date.parse(
                isoFromUnixSeconds(window.resetsAt) ?? "",
              );
              return [reset > current ? reset : fallback];
            });
            if (ordinaryUsageAllowed === false || deadlines.length) {
              const until = deadlines.length
                ? Math.max(...deadlines)
                : fallback;
              detectedLimitUntil = new Date(until).toISOString();
              detectedLimitReason = "ChatGPT usage limit reached";
            }
          }
        } catch {
          // Save rotated credentials even if the usage service is unavailable.
          // A live check reports the uncertainty to the caller.
        }

        assertCurrent();
        const stillThere = db
          .select({ limitedUntil: codexAccounts.limitedUntil })
          .from(codexAccounts)
          .where(eq(codexAccounts.name, name))
          .get();
        if (!stillThere) {
          throw new CodexAccountError(
            "codex_account_missing",
            `Codex ChatGPT account "${name}" was disconnected while refreshing`,
            404,
          );
        }

        const updatedBundle: StoredCodexAuthBundle = {
          authJson: updatedAuth.authJson,
          accessToken: updatedAuth.accessToken,
          chatgptAccountId,
          accessTokenExpiresAt: updatedAuth.accessTokenExpiresAt,
        };
        const sealed = seal(
          config.secretEncryptionKey,
          JSON.stringify(updatedBundle),
          codexAccountAad(name),
        );
        registerBundleSecrets(
          secrets,
          name,
          sealed.nonce.toString("hex"),
          updatedBundle,
        );
        const ts = now().toISOString();
        db.update(codexAccounts)
          .set({
            status: "connected",
            statusReason: null,
            chatgptAccountId,
            chatgptUserId:
              read.userId ?? updatedAuth.chatgptUserId ?? row.chatgptUserId,
            email: read.account.email ?? updatedAuth.email ?? row.email,
            planType,
            workspaceName:
              read.account.workspaceName ?? row.workspaceName ?? null,
            accessTokenExpiresAt: updatedAuth.accessTokenExpiresAt,
            // A concurrent run or a previous check may have reported a later reset.
            ...(detectedLimitUntil !== null &&
            (!stillThere.limitedUntil ||
              Date.parse(stillThere.limitedUntil) <
                Date.parse(detectedLimitUntil))
              ? {
                  limitedUntil: detectedLimitUntil,
                  limitReason: detectedLimitReason,
                }
              : {}),
            ...sealed,
            lastCheckedAt: ts,
            lastRefreshedAt: ts,
            updatedAt: ts,
          })
          .where(eq(codexAccounts.name, name))
          .run();

        return {
          accountName: name,
          accessToken: updatedAuth.accessToken,
          chatgptAccountId,
          chatgptPlanType: planType,
          tokenFingerprint: sha256Hex(updatedAuth.accessToken),
          refreshed: true,
          limitsVerified,
        };
      } finally {
        await proc.close().catch(() => {});
        rmSync(tempDir, { recursive: true, force: true });
      }
    })();

    inFlightRefresh.set(name, task);
    try {
      return await task;
    } finally {
      if (inFlightRefresh.get(name) === task) inFlightRefresh.delete(name);
    }
  }

  /**
   * Issues an ephemeral access token for a run bound to `name`.
   * Strictly scoped to `name`, respects revocation/expiry/limits, and serializes renewal.
   * Never returns a refresh token.
   */
  async function issueForRun(
    name: CodexAccountName,
    options: {
      forceRefresh?: boolean;
      previousTokenFingerprint?: string;
    } = {},
  ): Promise<IssuedChatgptToken> {
    const row = db
      .select()
      .from(codexAccounts)
      .where(eq(codexAccounts.name, name))
      .get();
    if (!row) {
      throw new CodexAccountError(
        "codex_account_missing",
        `Codex ChatGPT account "${name}" is not connected; connect it with sky codex-accounts connect ${name} or select another account with sky env set-codex <env> <account|api-key>`,
        404,
      );
    }
    if (row.status === "revoked") {
      throw new CodexAccountError(
        "codex_account_revoked",
        `Codex ChatGPT account "${name}" was revoked${row.statusReason ? ` (${row.statusReason})` : ""}; reconnect with sky codex-accounts connect ${name} or switch the environment with sky env set-codex <env> <account|api-key>`,
        409,
      );
    }
    if (row.status === "expired") {
      throw new CodexAccountError(
        "codex_account_expired",
        `Codex ChatGPT account "${name}" has expired${row.statusReason ? ` (${row.statusReason})` : ""}; reconnect with sky codex-accounts connect ${name} or switch the environment with sky env set-codex <env> <account|api-key>`,
        409,
      );
    }
    if (row.limitedUntil && Date.parse(row.limitedUntil) > now().getTime()) {
      throw new CodexAccountError(
        "codex_account_limited",
        `Sky has paused ChatGPT account "${name}" until ${row.limitedUntil}${row.limitReason ? ` (${row.limitReason})` : ""}. OpenAI’s reset time may differ. Sky keeps the selected billing method. Wait, switch accounts with sky env set-codex <env> <other-account|api-key>, or switch runtime with sky env set-runtime <env> <claude-code|fx>`,
        409,
      );
    }

    const bundle = readStoredBundle(row);
    const currentFingerprint = sha256Hex(bundle.accessToken);
    if (
      options.forceRefresh &&
      options.previousTokenFingerprint &&
      currentFingerprint !== options.previousTokenFingerprint &&
      !isExpiringSoon(bundle.accessTokenExpiresAt)
    ) {
      // Another concurrent runner already refreshed past the token this caller saw
      return {
        accountName: name,
        accessToken: bundle.accessToken,
        chatgptAccountId: row.chatgptAccountId,
        chatgptPlanType: row.planType,
        tokenFingerprint: currentFingerprint,
        refreshed: false,
      };
    }

    if (options.forceRefresh || isExpiringSoon(bundle.accessTokenExpiresAt)) {
      const gen = generationOf(name);
      const issued = await performSerializedRefresh(name);
      const current = get(name);
      if (generationOf(name) !== gen || current?.status !== "connected") {
        throw new CodexAccountError(
          "codex_account_missing",
          "The subscription changed during renewal. Check the current connection.",
        );
      }
      if (current.limitedUntil) {
        throw new CodexAccountError(
          "codex_account_limited",
          `Sky has paused ChatGPT account "${name}" until ${current.limitedUntil}. OpenAI’s reset time may differ.`,
        );
      }
      return issued;
    }

    return {
      accountName: name,
      accessToken: bundle.accessToken,
      chatgptAccountId: row.chatgptAccountId,
      chatgptPlanType: row.planType,
      tokenFingerprint: currentFingerprint,
      refreshed: false,
    };
  }

  /**
   * Checks a named ChatGPT account's health, plan, expiry and limits for an admin.
   * Refreshes via official managed `account/read { refreshToken: true }` when expired or `refresh: true`.
   */
  async function checkAccount(
    name: CodexAccountName,
    options: { refresh?: boolean; clearLimit?: boolean } = {},
  ): Promise<CodexAccountCheck | undefined> {
    const row = db
      .select()
      .from(codexAccounts)
      .where(eq(codexAccounts.name, name))
      .get();
    if (!row) return undefined;

    if (options.clearLimit) clearLimit(name);

    let refreshed = false;
    let problem: string | null = null;
    if (row.status === "connected") {
      const shouldRefresh =
        options.refresh === true || isExpiringSoon(row.accessTokenExpiresAt);
      if (shouldRefresh) {
        try {
          const result = await performSerializedRefresh(name);
          refreshed = true;
          if (!result.limitsVerified)
            problem =
              "Could not verify current ChatGPT usage limits. Try again.";
        } catch (err) {
          if (err instanceof CodexAccountError) {
            if (
              err.code === "codex_bin_missing" ||
              err.code === "codex_unsupported_flow"
            ) {
              throw err;
            }
            problem = err.message;
          } else {
            throw err;
          }
        }
      }
    }

    const updated = get(name);
    if (!updated) return undefined;
    if (updated.status === "revoked") {
      problem ??= `account "${name}" is revoked${updated.statusReason ? ` (${updated.statusReason})` : ""}; reconnect with sky codex-accounts connect ${name}`;
    } else if (updated.status === "expired") {
      problem ??= `account "${name}" is expired${updated.statusReason ? ` (${updated.statusReason})` : ""}; reconnect with sky codex-accounts connect ${name}`;
    } else if (updated.limitedUntil) {
      problem ??= `Sky has paused account "${name}" until ${updated.limitedUntil}${updated.limitReason ? ` (${updated.limitReason})` : ""}. OpenAI’s reset time may differ.`;
    }
    return {
      account: updated,
      refreshed,
      usable:
        updated.status === "connected" &&
        updated.limitedUntil === null &&
        problem === null,
      problem,
    };
  }

  /**
   * Disconnects a named ChatGPT account: cancels any pending sign-in, bumps its generation so any
   * in-flight refresh discards its result, and deletes the encrypted credentials from SQLite.
   */
  async function disconnect(
    name: CodexAccountName,
  ): Promise<CodexAccountDisconnected | undefined> {
    starting.delete(name);
    const cleanups: Promise<void>[] = [];
    for (const entry of pendingLogins.values()) {
      if (entry.name === name) {
        forgetLogin(entry);
        cleanups.push(cleanupLogin(entry, true));
      }
    }
    bumpGeneration(name);
    const affected = boundEnvs(name);
    const deleted = db
      .delete(codexAccounts)
      .where(eq(codexAccounts.name, name))
      .returning({ name: codexAccounts.name })
      .get();
    await Promise.all(cleanups);
    if (!deleted) return undefined;
    log(`disconnected Codex ChatGPT account ${name}`);
    return {
      name,
      disconnected: true,
      environments: affected,
    };
  }

  /** Terminates any open pending device-login child processes and cleans their temp dirs on shutdown. */
  async function close(): Promise<void> {
    closed = true;
    starting.clear();
    const active = [...pendingLogins.values()];
    for (const entry of active) forgetLogin(entry);
    await Promise.all(active.map((entry) => cleanupLogin(entry, true)));
  }

  return {
    list,
    get,
    startLogin,
    pollLogin,
    cancelLogin,
    issueForRun,
    checkAccount,
    disconnect,
    recordLimit,
    clearLimit,
    markRevoked,
    markExpired,
    close,
  };
}
