import { zValidator } from "@hono/zod-validator";
import {
  agents,
  type Db,
  environments,
  runEnvVars,
  runs,
  secrets,
} from "@sky/db";
import {
  AGY_CREDENTIAL_SECRETS,
  AGY_OAUTH_SECRET,
  type BaseProfiles,
  CODEX_API_KEY_AUTH,
  CODEX_OPENAI_API_KEY_SECRET,
  EnvironmentId,
  FX_CREDENTIAL_SECRETS,
  FX_GOOGLE_AUTH_SECRET,
  type RunId,
  WEBHOOK_SECRET_NAME,
} from "@sky/shared";
import { and, asc, eq, isNotNull, lte, notInArray } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";
import { adminOnly } from "./auth.js";
import { BASE_ENV_NAMES } from "./base-profile.js";
import { isCredentialListSecret } from "./claude-credentials.js";
import {
  envSecretAad,
  open,
  runEnvVarAad,
  type Sealed,
  seal,
} from "./crypto.js";
import { apiError } from "./errors.js";
import { factory } from "./factory.js";
import { liveEvents } from "./live-events.js";
import type { KnownSecrets } from "./redact.js";
import type { Tx } from "./runs.js";
import { switchCommand } from "./runtime.js";
import { body, jsonBody } from "./validation.js";

/** Matches the DB's name CHECK on `secrets` and `run_env_vars`. */
export const EnvVarName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

// the runner's own variables, and what would hijack the shell or node that start it
const reservedNames = new Set<string>([
  ...BASE_ENV_NAMES,
  "AGENT_ID",
  "RUN_ID",
  "API_BASE_URL",
  "AGENT_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "SKY_CLAUDE_AUTH",
  "SKY_CLAUDE_API_KEY",
  "SKY_CODEX_AUTH",
  "SKY_CODEX_ACCOUNT",
  "SKY_CODEX_CHATGPT_BASE_URL",
  "SKY_CODEX_OPENAI_BASE_URL",
  "SKY_CODEX_ACCESS_TOKEN",
  "SKY_CODEX_REFRESH_TOKEN",
  "SKY_REFRESH",
  "SKY_MEMORY_CAP_MB",
  "PROMPT",
  "PROMPT_FILE",
  "ENV_FILE",
  "REPO_DIR",
  "WORKTREES_DIR",
  "APPROVAL_POLICY",
  "AUTO_APPROVE",
  "APPROVAL_WAIT_MINUTES",
  "PUBLISH_WAIT_MINUTES",
  "SESSION_ID",
  "START_BRANCH",
  "SKY_SPRITE_API_SOCKET",
  "SKY_SPRITES_VERSION",
  "PATH",
  "HOME",
  "NODE_OPTIONS",
  "IS_SANDBOX",
]);

export const isReservedName = (name: string) => reservedNames.has(name);

/**
 * The variables that let a process call GitHub through the gateway as the environment's connector:
 * the env's own secrets set them, and nothing else may. Not reserved, so `sky secret set` takes them.
 */
export const CONNECTOR_NAMES: ReadonlySet<string> = new Set([
  "GITHUB_CONNECTOR",
  "GITHUB_GATEWAY_URL",
]);

export const reservedName = (c: Context, name: string) =>
  apiError(c, 400, "reserved_name", `${name} is reserved by sky`);

// a value is registered under its own nonce, so one replaced or deleted mid-run stays scrubbed
// from the events of a runner that still holds it
const envSecretKey = (envId: string, name: string, nonce: Buffer) =>
  `${envSecretAad(envId, name)}:${nonce.toString("hex")}`;

// `plain` stores the value like any other, but it is never hidden from output
const SecretInput = z.union([
  z.strictObject({ value: z.string().min(1), plain: z.boolean().optional() }),
  z.strictObject({ connector: z.string().min(1) }),
]);

/** Names Sky itself reads as a credential: they are always hidden, so `plain` is refused for them. */
const credentialNames: ReadonlySet<string> = new Set([
  ...AGY_CREDENTIAL_SECRETS,
  ...FX_CREDENTIAL_SECRETS,
  CODEX_OPENAI_API_KEY_SECRET,
  FX_GOOGLE_AUTH_SECRET,
  AGY_OAUTH_SECRET,
  WEBHOOK_SECRET_NAME,
  // the gateway URL can carry a credential in its userinfo
  ...CONNECTOR_NAMES,
]);

/** The env secrets a base profile's MCP servers read their `env` and `headers` values from. */
const mcpSecretNames = (profiles: BaseProfiles): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const profile of Object.values(profiles)) {
    for (const server of Object.values(profile.mcpServers)) {
      const refs = "env" in server ? server.env : server.headers;
      for (const name of Object.values(refs)) names.add(name);
    }
  }
  return names;
};

/** Names always hidden, whatever kind a stored row holds: one stored plain before it was refused. */
const hiddenNames = (profiles: BaseProfiles): ReadonlySet<string> =>
  new Set([...credentialNames, ...mcpSecretNames(profiles)]);

type SecretRow = typeof secrets.$inferSelect;

const present = (row: SecretRow) => ({
  name: row.name,
  kind: row.kind,
  ...(row.connector === null ? {} : { connector: row.connector }),
});

const sealedOf = (row: {
  ciphertext: Buffer | null;
  nonce: Buffer | null;
  keyVersion: number | null;
}): Sealed => {
  if (!row.ciphertext || !row.nonce || row.keyVersion === null) {
    throw new Error("a value secret is missing its ciphertext");
  }
  return {
    ciphertext: row.ciphertext,
    nonce: row.nonce,
    keyVersion: row.keyVersion,
  };
};

/**
 * The env's secrets as the runner gets them: a value secret decrypted, a connector secret as its
 * Sprites connection id, which a call through the sprite's connector gateway names. `only` limits
 * it to those names, so a step that needs two never decrypts the rest.
 */
export function openEnvSecrets(
  db: Db | Tx,
  key: Buffer,
  envId: EnvironmentId,
  only?: readonly string[],
): Map<string, string> {
  const rows = db
    .select()
    .from(secrets)
    .where(eq(secrets.envId, envId))
    .all()
    .filter((row) => !only || only.includes(row.name));
  return new Map(
    rows.map((row) => [
      row.name,
      row.connector ?? open(key, sealedOf(row), envSecretAad(envId, row.name)),
    ]),
  );
}

/** Whether the env stores a secret named `name`, of either kind; nothing is decrypted. */
export function hasSecret(db: Db, envId: EnvironmentId, name: string): boolean {
  return (
    db
      .select({ name: secrets.name })
      .from(secrets)
      .where(and(eq(secrets.envId, envId), eq(secrets.name, name)))
      .get() !== undefined
  );
}

/** Whether the env stores `name` as a connector secret, not a value. */
export function hasConnectorSecret(
  db: Db | Tx,
  envId: EnvironmentId,
  name: string,
): boolean {
  const row = db
    .select({ kind: secrets.kind })
    .from(secrets)
    .where(and(eq(secrets.envId, envId), eq(secrets.name, name)))
    .get();
  return row?.kind === "connector";
}

/**
 * The env's secrets among `vars` that output is redacted by: not a plain one, and not a value the
 * repo rule leaves in the text (`KnownSecrets.isPublic`), as `KnownSecrets.values()` has it.
 */
export function redactableSecrets(
  db: Db | Tx,
  known: KnownSecrets,
  envId: EnvironmentId,
  vars: ReadonlyMap<string, string>,
  profiles: BaseProfiles,
): Map<string, string> {
  const hidden = hiddenNames(profiles);
  const plain = new Set(
    db
      .select({ name: secrets.name })
      .from(secrets)
      .where(and(eq(secrets.envId, envId), eq(secrets.kind, "plain")))
      .all()
      .map((row) => row.name),
  );
  return new Map(
    [...vars].filter(
      ([name, value]) =>
        (!plain.has(name) || hidden.has(name)) && !known.isPublic(value),
    ),
  );
}

/** A run's envVars, decrypted; one purged after its TTL is gone. */
export function openRunEnvVars(
  db: Db,
  key: Buffer,
  runId: RunId,
): Map<string, string> {
  const rows = db
    .select()
    .from(runEnvVars)
    .where(eq(runEnvVars.runId, runId))
    .all();
  return new Map(
    rows.map((row) => [
      row.name,
      open(key, row, runEnvVarAad(runId, row.name)),
    ]),
  );
}

/** Stores a run's envVars sealed, expiring `ttlSeconds` from now. */
export function storeRunEnvVars(
  tx: Tx,
  key: Buffer,
  runId: RunId,
  envVars: Record<string, string>,
  ttlSeconds: number,
): void {
  const entries = Object.entries(envVars);
  if (entries.length === 0) return;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  tx.insert(runEnvVars)
    .values(
      entries.map(([name, value]) => ({
        runId,
        name,
        expiresAt,
        ...seal(key, value, runEnvVarAad(runId, name)),
      })),
    )
    .run();
}

/** Moves the expiry of each of a run's envVars `byMs` later, keeping the lifetime each was stored with. */
export function postponeRunEnvVars(tx: Tx, runId: RunId, byMs: number): void {
  const rows = tx
    .select({ name: runEnvVars.name, expiresAt: runEnvVars.expiresAt })
    .from(runEnvVars)
    .where(eq(runEnvVars.runId, runId))
    .all();
  for (const { name, expiresAt } of rows) {
    tx.update(runEnvVars)
      .set({
        expiresAt: new Date(Date.parse(expiresAt) + byMs).toISOString(),
      })
      .where(and(eq(runEnvVars.runId, runId), eq(runEnvVars.name, name)))
      .run();
  }
}

// the members of fx's google-auth.json (and agy's token document) that are credentials on their own
const GOOGLE_AUTH_SECRETS = new Set([
  "access_token",
  "refresh_token",
  "dpop_private_key",
]);

const secretLeaves = (value: unknown, out: string[]): void => {
  if (typeof value === "string") out.push(value);
  else if (value !== null && typeof value === "object") {
    out.push(JSON.stringify(value));
    for (const inner of Object.values(value)) secretLeaves(inner, out);
  }
};

/**
 * Values inside an `FX_GOOGLE_AUTH_JSON` or `AGY_OAUTH_TOKEN` that are secrets on their own: a token or
 * the DPoP key, which a log or a command's output can show without the whole document. Empty for any other secret, or for
 * a value that isn't JSON.
 */
export function secretParts(name: string, value: string): string[] {
  // agy's OAuth token is a document of the same kind when it isn't a bare token
  if (name !== FX_GOOGLE_AUTH_SECRET && name !== AGY_OAUTH_SECRET) return [];
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    for (const [key, inner] of Object.entries(node)) {
      if (GOOGLE_AUTH_SECRETS.has(key)) secretLeaves(inner, out);
      else walk(inner);
    }
  };
  try {
    walk(JSON.parse(value));
  } catch {
    return [];
  }
  return out;
}

/** Registers `value` under `key`, and the secrets inside it (`secretParts`) under keys that start with it. */
function addWithParts(
  known: KnownSecrets,
  key: string,
  name: string,
  value: string,
): void {
  known.add(key, value);
  secretParts(name, value).forEach((part, i) => {
    known.add(`${key}#part${i}`, part);
  });
}

/**
 * The redaction key of a connector secret's connection id. The gateway serves a request on the id
 * alone, so it is scrubbed from events and requests like any other secret value. Like a value's
 * nonce, the key names the id it holds: an id replaced or deleted stays scrubbed until a restart,
 * because a run started with it still holds it, and deleting the secret doesn't revoke the
 * connector.
 */
const connectorKey = (envId: string, name: string, connector: string) =>
  `${envSecretAad(envId, name)}:connector:${connector}`;

/** Registers a run's envVars with redaction, until `purgeExpiredEnvVars` drops them. */
export function registerRunEnvVars(
  known: KnownSecrets,
  runId: RunId,
  envVars: Record<string, string>,
): void {
  for (const [name, value] of Object.entries(envVars)) {
    addWithParts(known, runEnvVarAad(runId, name), name, value);
  }
}

/**
 * Deletes envVars past their expiry and drops them from redaction. A queued launch keeps its own: its
 * expiry moves later by as long as it was held when it is released (`postponeRunEnvVars`).
 */
export function purgeExpiredEnvVars(
  db: Db,
  known: KnownSecrets,
  now: Date,
): void {
  const purged = db
    .delete(runEnvVars)
    .where(
      and(
        lte(runEnvVars.expiresAt, now.toISOString()),
        notInArray(
          runEnvVars.runId,
          db
            .select({ id: runs.id })
            .from(runs)
            .where(eq(runs.status, "queued")),
        ),
      ),
    )
    .returning({ runId: runEnvVars.runId, name: runEnvVars.name })
    .all();
  for (const { runId, name } of purged) {
    known.remove(runEnvVarAad(runId, name));
    known.removePrefix(`${runEnvVarAad(runId, name)}#part`);
  }
}

/**
 * Registers every stored env value secret (not a plain one), connector secret's id and held run envVar
 * with redaction, and every environment's repo as public.
 */
export function registerStoredValues(
  db: Db,
  key: Buffer,
  known: KnownSecrets,
  profiles: BaseProfiles,
): void {
  for (const row of db
    .select({ id: environments.id, repo: environments.repo })
    .from(environments)
    .all()) {
    known.setRepo(row.id, row.repo);
  }
  const hidden = hiddenNames(profiles);
  const values = db
    .select()
    .from(secrets)
    .where(isNotNull(secrets.ciphertext))
    .all()
    .filter((row) => row.kind === "value" || hidden.has(row.name));
  for (const row of values) {
    const sealed = sealedOf(row);
    addWithParts(
      known,
      envSecretKey(row.envId, row.name, sealed.nonce),
      row.name,
      open(key, sealed, envSecretAad(row.envId, row.name)),
    );
  }
  for (const row of db
    .select()
    .from(secrets)
    .where(isNotNull(secrets.connector))
    .all()) {
    if (row.connector !== null) {
      known.add(
        connectorKey(row.envId, row.name, row.connector),
        row.connector,
      );
    }
  }
  for (const row of db.select().from(runEnvVars).all()) {
    const aad = runEnvVarAad(row.runId, row.name);
    addWithParts(known, aad, row.name, open(key, row, aad));
  }
}

// The effective runtime can come from a run override, regardless of the stored default.
const startingWithApiKey = (db: Db, id: EnvironmentId) =>
  db
    .select({ id: runs.id })
    .from(runs)
    .innerJoin(agents, eq(runs.agentId, agents.id))
    .where(
      and(
        eq(agents.envId, id),
        eq(runs.status, "starting"),
        eq(runs.codexAuth, CODEX_API_KEY_AUTH),
      ),
    )
    .get() !== undefined;
const keyInUse =
  "Wait for the Codex run to finish starting before changing or removing its OpenAI API key.";

const notFound = "no such environment";

const envParam = zValidator(
  "param",
  z.object({ id: EnvironmentId }),
  (result, c) => {
    if (!result.success) return apiError(c, 404, "not_found", notFound);
  },
);

const envExists = (db: Db, id: EnvironmentId) =>
  db
    .select({ id: environments.id })
    .from(environments)
    .where(eq(environments.id, id))
    .get() !== undefined;

/** `/:id/secrets`, mounted beside the environment routes; an issued key can't list, set or delete one. */
export function secretRoutes() {
  return factory
    .createApp()
    .use("/:id/secrets/*", adminOnly)
    .get("/:id/secrets", envParam, (c) => {
      const { id } = c.req.valid("param");
      const db = c.var.db;
      if (!envExists(db, id)) return apiError(c, 404, "not_found", notFound);
      const rows = db
        .select()
        .from(secrets)
        .where(eq(secrets.envId, id))
        .orderBy(asc(secrets.name))
        .all();
      return c.json({ data: rows.map(present) }, 200);
    })
    .put("/:id/secrets/:name", envParam, jsonBody, body(SecretInput), (c) => {
      const { id } = c.req.valid("param");
      const name = c.req.param("name");
      if (!EnvVarName.safeParse(name).success) {
        return apiError(
          c,
          400,
          "invalid_name",
          "a secret name is letters, digits and _, not starting with a digit",
        );
      }
      if (isReservedName(name)) return reservedName(c, name);
      const input = c.req.valid("json");
      const plain = "value" in input && input.plain === true;
      const hidden = hiddenNames(c.var.config.baseProfiles);
      if (plain && hidden.has(name)) {
        return apiError(
          c,
          400,
          "plain_refused",
          `${name} is a credential sky reads, so it is always hidden; store it without plain`,
        );
      }
      const db = c.var.db;
      if (!envExists(db, id)) return apiError(c, 404, "not_found", notFound);
      if (name === CODEX_OPENAI_API_KEY_SECRET && startingWithApiKey(db, id)) {
        return apiError(c, 409, "run_active", keyInUse);
      }
      const sealed =
        "value" in input
          ? seal(
              c.var.config.secretEncryptionKey,
              input.value,
              envSecretAad(id, name),
            )
          : null;
      const fields = sealed
        ? {
            kind: plain ? ("plain" as const) : ("value" as const),
            connector: null,
            ...sealed,
          }
        : {
            kind: "connector" as const,
            connector: "connector" in input ? input.connector : null,
            ciphertext: null,
            nonce: null,
            keyVersion: null,
          };
      const row = db
        .insert(secrets)
        .values({ envId: id, name, ...fields })
        .onConflictDoUpdate({
          target: [secrets.envId, secrets.name],
          set: fields,
        })
        .returning()
        .get();
      if (plain && "value" in input) {
        // only this value stops being hidden: a different one set before stays scrubbed until a
        // restart, like a deleted one, as a run started with it still holds it
        c.var.secrets.removeValue(`${envSecretAad(id, name)}:`, input.value);
      } else if (sealed && "value" in input) {
        addWithParts(
          c.var.secrets,
          envSecretKey(id, name, sealed.nonce),
          name,
          input.value,
        );
      }
      if ("connector" in input) {
        c.var.secrets.add(
          connectorKey(id, name, input.connector),
          input.connector,
        );
      }
      if (isCredentialListSecret(name)) liveEvents.credentialsChanged("secret");
      return c.json(present(row), 200);
    })
    .delete("/:id/secrets/:name", envParam, (c) => {
      const { id } = c.req.valid("param");
      const name = c.req.param("name");
      // an environment on Codex API-key mode can't lose its direct OpenAI key while running on Codex
      if (name === CODEX_OPENAI_API_KEY_SECRET) {
        if (startingWithApiKey(c.var.db, id))
          return apiError(c, 409, "run_active", keyInUse);
        const codexOwner = c.var.db
          .select({
            runtime: environments.runtime,
            codexAccount: environments.codexAccount,
            name: environments.name,
          })
          .from(environments)
          .where(eq(environments.id, id))
          .get();
        if (
          codexOwner?.runtime === "codex" &&
          codexOwner.codexAccount === CODEX_API_KEY_AUTH &&
          hasSecret(c.var.db, id, name)
        ) {
          return apiError(
            c,
            409,
            "credential_required",
            `${CODEX_OPENAI_API_KEY_SECRET} is required while this environment runs on Codex in api-key mode; switch to a ChatGPT account with sky env set-codex ${codexOwner.name} <account>, or switch runtime: ${switchCommand(codexOwner.name, "claude-code")}`,
          );
        }
      }
      // an environment on agy can't lose its last credential: its next run would fail on it
      const isAgyCredential = (
        AGY_CREDENTIAL_SECRETS as readonly string[]
      ).includes(name);
      const owner = isAgyCredential
        ? c.var.db
            .select({
              runtime: environments.runtime,
              name: environments.name,
            })
            .from(environments)
            .where(eq(environments.id, id))
            .get()
        : undefined;
      if (
        owner?.runtime === "agy" &&
        hasSecret(c.var.db, id, name) &&
        !AGY_CREDENTIAL_SECRETS.some(
          (other) => other !== name && hasSecret(c.var.db, id, other),
        )
      ) {
        return apiError(
          c,
          409,
          "credential_required",
          `${name} is the last of ${AGY_CREDENTIAL_SECRETS.join(" or ")} on this environment, which runs on agy and needs one of them; set the other first or switch the runtime: ${switchCommand(owner.name, "claude-code")}`,
        );
      }
      const deleted = c.var.db
        .delete(secrets)
        .where(and(eq(secrets.envId, id), eq(secrets.name, name)))
        .returning({ name: secrets.name })
        .get();
      if (!deleted) return apiError(c, 404, "not_found", "no such secret");
      if (isCredentialListSecret(name)) liveEvents.credentialsChanged("secret");
      return c.body(null, 204);
    });
}
