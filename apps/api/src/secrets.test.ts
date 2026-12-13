import { SpritesClient } from "@fly/sprites";
import { agents, type Db, environments, migrate, openDb, runs } from "@sky/db";
import {
  AGY_CREDENTIAL_SECRETS,
  type AgentId,
  BaseProfiles,
  type EnvironmentId,
  FX_CREDENTIAL_SECRETS,
  type RunId,
  WEBHOOK_SECRET_NAME,
} from "@sky/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mintAgentToken } from "./agent-token.js";
import { createApp } from "./app.js";
import { runEnvVarAad, seal } from "./crypto.js";
import { KnownSecrets, redact } from "./redact.js";
import {
  CONNECTOR_NAMES,
  openEnvSecrets,
  registerRunEnvVars,
  secretParts,
} from "./secrets.js";
import { spriteNameFor } from "./sprites.js";
import { spritesToken, stubSprites, testConfig } from "./testing/sprites.js";

const apiKey = "k".repeat(40);
const config = testConfig();

let db: Db;
let app: ReturnType<typeof createApp>;
const newApp = () =>
  createApp({
    db,
    config,
    sprites: new SpritesClient(spritesToken),
    log: () => {},
    nudgeDeliveries: () => {},
  });
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db);
  stubSprites();
  app = newApp();
});
afterEach(() => {
  if (db.$client.open) db.$client.close();
});

const auth = { Authorization: `Bearer ${apiKey}` };
const json = { ...auth, "Content-Type": "application/json" };

function env(id = "env_secrets", repo = "acme/kru"): EnvironmentId {
  db.insert(environments)
    .values({
      id: id as EnvironmentId,
      name: id,
      repo,
      setup: "",
      status: "ready",
      spriteName: spriteNameFor(id),
      checkpointId: "v1",
    })
    .run();
  return id as EnvironmentId;
}

const put = (envId: string, name: string, body: unknown) =>
  app.request(`/v1/environments/${envId}/secrets/${name}`, {
    method: "PUT",
    headers: json,
    body: JSON.stringify(body),
  });

const list = async (envId: string) => {
  const res = await app.request(`/v1/environments/${envId}/secrets`, {
    headers: auth,
  });
  return { status: res.status, body: await res.json() };
};

const rawSecrets = () =>
  db.$client.prepare("select * from secrets order by name").all() as Record<
    string,
    unknown
  >[];

const plaintext = "ghp_plaintext-secret-value-0001";

test("a connector secret's connection id is redacted like any secret value: when set, after a restart, and still once replaced or deleted", async () => {
  const known = KnownSecrets.fromConfig(config);
  const appWith = (secrets: KnownSecrets) =>
    createApp({
      db,
      config,
      sprites: new SpritesClient(spritesToken),
      log: () => {},
      nudgeDeliveries: () => {},
      secrets,
    });
  const live = appWith(known);
  const envId = env();
  const id = "conn_0123456789abcdef";
  const set = (name: string, body: unknown) =>
    live.request(`/v1/environments/${envId}/secrets/${name}`, {
      method: "PUT",
      headers: json,
      body: JSON.stringify(body),
    });
  const scrubbed = (secrets: KnownSecrets) =>
    redact(`gateway/github/${id}/repos/acme/widgets`, secrets.values());

  expect((await set("GITHUB_CONNECTOR", { connector: id })).status).toBe(200);
  expect(scrubbed(known)).toBe("gateway/github/[redacted]/repos/acme/widgets");

  // a restarted API learns it from the stored row
  const restarted = KnownSecrets.fromConfig(config);
  appWith(restarted);
  expect(scrubbed(restarted)).toBe(
    "gateway/github/[redacted]/repos/acme/widgets",
  );

  // set again to another id, then to a value, then deleted: a run started with an earlier id still
  // holds it, and the connector still serves it, so every id stays scrubbed until a restart
  const other = "conn_fedcba9876543210";
  await set("GITHUB_CONNECTOR", { connector: other });
  expect(known.values()).toContain(other);
  expect(known.values()).toContain(id);
  expect((await set("GITHUB_CONNECTOR", { value: plaintext })).status).toBe(
    200,
  );
  expect(
    (
      await live.request(`/v1/environments/${envId}/secrets/GITHUB_CONNECTOR`, {
        method: "DELETE",
        headers: auth,
      })
    ).status,
  ).toBe(204);
  expect(known.values()).toEqual(expect.arrayContaining([id, other]));
  expect(scrubbed(known)).toBe("gateway/github/[redacted]/repos/acme/widgets");

  // a restart forgets the ids no longer stored, as it does replaced values
  const afterDelete = KnownSecrets.fromConfig(config);
  appWith(afterDelete);
  expect(afterDelete.values()).not.toContain(id);
  expect(afterDelete.values()).not.toContain(other);
});

test("PUT of a value answers its name and kind, never the value, and stores no plaintext", async () => {
  const envId = env();
  const res = await put(envId, "GITHUB_TOKEN", { value: plaintext });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ name: "GITHUB_TOKEN", kind: "value" });
  const rows = rawSecrets();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    env_id: envId,
    name: "GITHUB_TOKEN",
    kind: "value",
    connector: null,
    key_version: 1,
  });
  const raw = JSON.stringify(
    rows.map((r) => ({
      ...r,
      ciphertext: (r.ciphertext as Buffer).toString("latin1"),
    })),
  );
  expect(raw).not.toContain(plaintext);
  expect(raw).not.toContain("plaintext");
});

test("GET lists names and kinds in name order, never a value; a connector names its connector", async () => {
  const envId = env();
  await put(envId, "Z_TOKEN", { value: plaintext });
  await put(envId, "A_GITHUB", { connector: "github" });
  expect(await list(envId)).toEqual({
    status: 200,
    body: {
      data: [
        { name: "A_GITHUB", kind: "connector", connector: "github" },
        { name: "Z_TOKEN", kind: "value" },
      ],
    },
  });
});

test("a connector secret stores only its connector name", async () => {
  const envId = env();
  const res = await put(envId, "GH", { connector: "github" });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    name: "GH",
    kind: "connector",
    connector: "github",
  });
  expect(rawSecrets()).toEqual([
    {
      env_id: envId,
      name: "GH",
      kind: "connector",
      connector: "github",
      ciphertext: null,
      nonce: null,
      key_version: null,
    },
  ]);
});

test("PUT replaces a secret, value to connector and back, under a fresh nonce", async () => {
  const envId = env();
  await put(envId, "TOKEN", { value: plaintext });
  const nonceOf = (row: Record<string, unknown> | undefined) =>
    row?.nonce as Buffer;
  const firstNonce = nonceOf(rawSecrets()[0]);
  await put(envId, "TOKEN", { connector: "github" });
  expect(rawSecrets()[0]).toMatchObject({ kind: "connector", nonce: null });
  await put(envId, "TOKEN", { value: plaintext });
  const rows = rawSecrets();
  expect(rows).toHaveLength(1);
  expect(nonceOf(rows[0]).equals(firstNonce)).toBe(false);
});

test("DELETE answers 204, then 404 once gone; GET and PUT on an unknown env are 404", async () => {
  const envId = env();
  await put(envId, "TOKEN", { value: plaintext });
  const del = () =>
    app.request(`/v1/environments/${envId}/secrets/TOKEN`, {
      method: "DELETE",
      headers: auth,
    });
  expect((await del()).status).toBe(204);
  expect(rawSecrets()).toEqual([]);
  expect((await del()).status).toBe(404);
  expect((await list("env_missing")).status).toBe(404);
  expect((await put("env_missing", "TOKEN", { value: "x" })).status).toBe(404);
  expect(rawSecrets()).toEqual([]);
});

test.each([
  ["PATH", 400, "reserved_name"],
  ["AGENT_TOKEN", 400, "reserved_name"],
  ["SKY_REFRESH", 400, "reserved_name"],
  ["ENV_FILE", 400, "reserved_name"],
  ["AUTO_APPROVE", 400, "reserved_name"],
  ["1BAD", 400, "invalid_name"],
  ["BAD-NAME", 400, "invalid_name"],
])("PUT of %s is %i %s and stores nothing", async (name, status, code) => {
  const res = await put(env(), name, { value: plaintext });
  expect(res.status).toBe(status);
  expect(await res.json()).toMatchObject({ error: { code } });
  expect(rawSecrets()).toEqual([]);
});

test("a body with both or neither of value and connector is 400", async () => {
  const envId = env();
  for (const body of [{}, { value: "a", connector: "b" }, { value: "" }]) {
    expect((await put(envId, "TOKEN", body)).status).toBe(400);
  }
  expect(rawSecrets()).toEqual([]);
});

test("the secret routes need the API key", async () => {
  const envId = env();
  const res = await app.request(`/v1/environments/${envId}/secrets/TOKEN`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value: plaintext }),
  });
  expect(res.status).toBe(401);
  expect((await app.request(`/v1/environments/${envId}/secrets`)).status).toBe(
    401,
  );
  expect(rawSecrets()).toEqual([]);
});

/** A running run on the env, and the event its runner would post carrying `message`. */
function runOn(envId: EnvironmentId) {
  const agentId = "agt_redact" as AgentId;
  const runId = "run_redact" as RunId;
  db.insert(agents)
    .values({
      id: agentId,
      envId,
      branch: `claude/${agentId}`,
      status: "running",
    })
    .run();
  db.insert(runs).values({ id: runId, agentId, status: "running" }).run();
  return (target: typeof app, message: string) =>
    target.request("/internal/events", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mintAgentToken(config.apiKey, runId)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        runId,
        type: "claude.Message",
        payload: { text: message },
      }),
    });
}

const storedEvents = () =>
  JSON.stringify(db.$client.prepare("select * from events").all());

// opaque: no token pattern would catch it, only the registry
const opaque = "opaque-secret-value-0042";

test("a value set at runtime is redacted from an event a runner posts", async () => {
  const envId = env();
  await put(envId, "DB_PASSWORD", { value: opaque });
  const post = runOn(envId);
  expect((await post(app, `connecting with ${opaque}`)).status).toBeLessThan(
    300,
  );
  expect(storedEvents()).not.toContain(opaque);
  expect(storedEvents()).toContain("connecting with [redacted]");
});

test("a value stored before the app started is redacted too", async () => {
  const envId = env();
  await put(envId, "DB_PASSWORD", { value: opaque });
  const post = runOn(envId);
  expect((await post(newApp(), `leaked ${opaque}`)).status).toBeLessThan(300);
  expect(storedEvents()).toContain("leaked [redacted]");
});

const copySealed = (
  fromEnv: string,
  fromName: string,
  toEnv: string,
  toName: string,
) =>
  db.$client
    .prepare(
      `insert into secrets (env_id, name, kind, ciphertext, nonce, key_version)
       select ?, ?, kind, ciphertext, nonce, key_version from secrets where env_id = ? and name = ?`,
    )
    .run(toEnv, toName, fromEnv, fromName);

test.each([
  ["another env", "env_two", "TOKEN"],
  ["another name", "env_one", "OTHER"],
])(
  "a secret's ciphertext copied onto %s refuses to open when the app boots",
  async (_label, toEnv, toName) => {
    const one = env("env_one");
    env("env_two");
    await put(one, "TOKEN", { value: opaque });
    expect(() => newApp()).not.toThrow();

    copySealed(one, "TOKEN", toEnv, toName);

    expect(() => newApp()).toThrow();
  },
);

test("a run envVar's ciphertext copied onto another run or name refuses to open when the app boots", () => {
  const { agentId } = (() => {
    const envId = env();
    const agentId = "agt_vars" as AgentId;
    db.insert(agents)
      .values({
        id: agentId,
        envId,
        branch: "claude/agt_vars",
        status: "running",
      })
      .run();
    return { agentId };
  })();
  for (const id of ["run_one", "run_two"]) {
    db.insert(runs)
      .values({ id: id as RunId, agentId, status: "running" })
      .run();
  }
  const insert = db.$client.prepare(
    "insert into run_env_vars (run_id, name, ciphertext, nonce, key_version, expires_at) values (?, ?, ?, ?, ?, '2099-01-01T00:00:00.000Z')",
  );
  const sealed = seal(
    config.secretEncryptionKey,
    opaque,
    runEnvVarAad("run_one", "VAR"),
  );
  insert.run(
    "run_one",
    "VAR",
    sealed.ciphertext,
    sealed.nonce,
    sealed.keyVersion,
  );
  expect(() => newApp()).not.toThrow();

  insert.run(
    "run_two",
    "VAR",
    sealed.ciphertext,
    sealed.nonce,
    sealed.keyVersion,
  );

  expect(() => newApp()).toThrow();
});

test("a run envVar FX_GOOGLE_AUTH_JSON is scrubbed whole and by its tokens, and all of it is dropped when the envVar is", () => {
  const known = new KnownSecrets();
  const runId = "run_authparts" as RunId;
  registerRunEnvVars(known, runId, {
    FX_GOOGLE_AUTH_JSON: JSON.stringify({
      access_token: "ya29.access-token-value",
      refresh_token: "1//refresh-token-value",
      dpop_private_key: { kty: "EC", d: "private-scalar-value" },
    }),
  });
  const shown =
    "a ya29.access-token-value b 1//refresh-token-value c private-scalar-value d";
  expect(redact(shown, known.values())).toBe(
    "a [redacted] b [redacted] c [redacted] d",
  );
  known.removePrefix(`${runEnvVarAad(runId, "FX_GOOGLE_AUTH_JSON")}`);
  expect(known.values()).toEqual([]);
});

test("a Google access token is scrubbed by its shape, though no one registered it", () => {
  expect(redact("token ya29.a0AfH6SMBx_refreshed-value-123 end", [])).toBe(
    "token [redacted] end",
  );
});

test("FX_GOOGLE_AUTH_JSON's tokens and DPoP key are scrubbed on their own, a key object whole and by its members", () => {
  const auth = JSON.stringify({
    access_token: "ya29.access-token-value",
    nested: { refresh_token: "1//refresh-token-value" },
    dpop_private_key: { kty: "EC", d: "private-scalar-value" },
    note: "harmless text",
  });
  expect(secretParts("FX_GOOGLE_AUTH_JSON", auth)).toEqual([
    "ya29.access-token-value",
    "1//refresh-token-value",
    JSON.stringify({ kty: "EC", d: "private-scalar-value" }),
    "EC",
    "private-scalar-value",
  ]);
  expect(secretParts("OTHER", auth)).toEqual([]);
  expect(secretParts("FX_GOOGLE_AUTH_JSON", "not json")).toEqual([]);
});

test("AGY_OAUTH_TOKEN is scrubbed as a value, a Google token in it on its own, and a refresh token by its shape", async () => {
  const envId = env();
  await put(envId, "AGY_OAUTH_TOKEN", { value: opaque });
  const post = runOn(envId);
  expect((await post(app, `agy token ${opaque}`)).status).toBeLessThan(300);
  expect(storedEvents()).not.toContain(opaque);
  const json = JSON.stringify({
    access_token: "ya29.agy-access-token-value",
    refresh_token: "1//agy-refresh-token-value",
  });
  expect(secretParts("AGY_OAUTH_TOKEN", json)).toEqual([
    "ya29.agy-access-token-value",
    "1//agy-refresh-token-value",
  ]);
  expect(redact("seen 1//0gAbCdEfGhIjKlMnOpQrStUv here", [])).toBe(
    "seen [redacted] here",
  );
});

const del = (envId: string, name: string) =>
  app.request(`/v1/environments/${envId}/secrets/${name}`, {
    method: "DELETE",
    headers: auth,
  });

test("the last of AGY_OAUTH_TOKEN and GEMINI_API_KEY can't be deleted while the environment runs on agy", async () => {
  const envId = env();
  db.update(environments)
    .set({ runtime: "agy" })
    .where(eq(environments.id, envId))
    .run();
  await put(envId, "AGY_OAUTH_TOKEN", { value: "oauth-value-one" });
  await put(envId, "GEMINI_API_KEY", { value: "gemini-value-one" });
  // one of the two remains
  expect((await del(envId, "AGY_OAUTH_TOKEN")).status).toBe(204);
  const refusal = await del(envId, "GEMINI_API_KEY");
  expect(refusal.status).toBe(409);
  const body = (await refusal.json()) as {
    error: { code: string; message: string };
  };
  expect(body.error.code).toBe("credential_required");
  expect(body.error.message).toContain("GEMINI_API_KEY");
  expect(body.error.message).toContain("sky env set-runtime");
  const left = (await list(envId)).body as { data: { name: string }[] };
  expect(left.data.map((s) => s.name)).toEqual(["GEMINI_API_KEY"]);
  // an unrelated secret deletes, and so does the credential once the environment runs on another runtime
  await put(envId, "OTHER", { value: "other-value-one" });
  expect((await del(envId, "OTHER")).status).toBe(204);
  db.update(environments)
    .set({ runtime: "claude-code" })
    .where(eq(environments.id, envId))
    .run();
  expect((await del(envId, "GEMINI_API_KEY")).status).toBe(204);
});

describe("public repo names and plain settings", () => {
  const prUrl =
    "https://github.com/better-giving/better-giving-platform/pull/371";
  const repo = "better-giving/better-giving-platform";
  const liveApp = (appConfig = config) => {
    const known = KnownSecrets.fromConfig(appConfig);
    const live = createApp({
      db,
      config: appConfig,
      sprites: new SpritesClient(spritesToken),
      log: () => {},
      nudgeDeliveries: () => {},
      secrets: known,
    });
    const set = (envId: string, name: string, body: unknown) =>
      live.request(`/v1/environments/${envId}/secrets/${name}`, {
        method: "PUT",
        headers: json,
        body: JSON.stringify(body),
      });
    return { known, set, live };
  };

  test("a value secret that is part of the repo name stays in the text, and one that is not is hidden with its escaped forms", async () => {
    const envId = env("env_public", repo);
    const { known, set } = liveApp();
    expect((await set(envId, "ORG", { value: "better-giving" })).status).toBe(
      200,
    );
    const stage = 'stage "x"/y';
    expect((await set(envId, "STAGE", { value: stage })).status).toBe(200);
    expect(redact(prUrl, known.values())).toBe(prUrl);
    expect(redact('{"cwd":"better-giving-platform"}', known.values())).toBe(
      '{"cwd":"better-giving-platform"}',
    );
    expect(redact(`say ${stage}`, known.values())).toBe("say [redacted]");
    expect(redact(JSON.stringify({ t: stage }), known.values())).toBe(
      '{"t":"[redacted]"}',
    );
    // a restart keeps the rule: the repos come from the stored environments
    const restarted = liveApp().known;
    expect(redact(prUrl, restarted.values())).toBe(prUrl);
    expect(restarted.values()).toContain(stage);
  });

  test("the repo rule matches whole words only: partial words and other separators stay hidden, other case and whole runs are public", async () => {
    const envId = env("env_words", repo);
    const { known, set } = liveApp();
    const hidden = [
      "better-givin",
      "giving-plat",
      "platformx",
      "better_giving",
    ];
    const exposed = ["BETTER-GIVING", "Giving-Platform", repo];
    for (const [i, value] of [...hidden, ...exposed].entries()) {
      expect((await set(envId, `WORD_${i}`, { value })).status).toBe(200);
    }
    const scrubbed = known.values();
    for (const value of hidden) expect(scrubbed).toContain(value);
    for (const value of exposed) expect(scrubbed).not.toContain(value);
  });

  test("a plain value reaches the run's environment, lists as plain and never joins redaction", async () => {
    const envId = env();
    const { known, set } = liveApp();
    const slug = "checkout-staging";
    const res = await set(envId, "STAGE_NAME", { value: slug, plain: true });
    expect(await res.json()).toEqual({ name: "STAGE_NAME", kind: "plain" });
    expect(known.values()).not.toContain(slug);
    expect(redact(`deploy ${slug}`, known.values())).toBe(`deploy ${slug}`);
    expect(
      openEnvSecrets(db, config.secretEncryptionKey, envId).get("STAGE_NAME"),
    ).toBe(slug);
    expect((await list(envId)).body).toEqual({
      data: [{ name: "STAGE_NAME", kind: "plain" }],
    });
    const sealed = rawSecrets()[0]?.ciphertext;
    expect(sealed).toBeInstanceOf(Buffer);
    const leaked = Buffer.from(sealed as Buffer).includes(slug);
    expect(leaked, "sealed at rest").toBe(false);
    // a restart doesn't register it
    expect(liveApp().known.values()).not.toContain(slug);
  });

  test("switching a name between value and plain adds and removes it from redaction", async () => {
    const envId = env();
    const { known, set } = liveApp();
    const slug = "checkout-staging";
    await set(envId, "STAGE_NAME", { value: slug });
    expect(known.values()).toContain(slug);
    await set(envId, "STAGE_NAME", { value: slug, plain: true });
    expect(known.values()).not.toContain(slug);
    expect((await list(envId)).body).toEqual({
      data: [{ name: "STAGE_NAME", kind: "plain" }],
    });
    await set(envId, "STAGE_NAME", { value: slug });
    expect(known.values()).toContain(slug);
    expect((await list(envId)).body).toEqual({
      data: [{ name: "STAGE_NAME", kind: "value" }],
    });
  });

  test("a name reset as plain to a different string keeps its old value hidden until a restart", async () => {
    const envId = env();
    const { known, set } = liveApp();
    const old = "sk-old-live-value-0001";
    await set(envId, "STAGE_NAME", { value: old });
    await set(envId, "STAGE_NAME", { value: "checkout-staging", plain: true });
    expect(known.values()).toContain(old);
    expect(known.values()).not.toContain("checkout-staging");
    expect(liveApp().known.values()).not.toContain(old);
  });

  test("a value set twice then made plain keeps the earlier value hidden, and unhides the one it now holds under every key", async () => {
    const envId = env();
    const { known, set } = liveApp();
    const earlier = "earlier-staging";
    const slug = "checkout-staging";
    await set(envId, "STAGE_NAME", { value: earlier });
    await set(envId, "STAGE_NAME", { value: slug });
    await set(envId, "STAGE_NAME", { value: slug });
    await set(envId, "STAGE_NAME", { value: slug, plain: true });
    expect(known.values()).toContain(earlier);
    expect(known.values()).not.toContain(slug);
    expect(redact(`deploy ${slug}`, known.values())).toBe(`deploy ${slug}`);
  });

  test("plain is refused with a connector and on a credential Sky reads", async () => {
    const envId = env();
    const { set } = liveApp();
    const both = await set(envId, "X_NAME", { connector: "c1", plain: true });
    expect(both.status).toBe(400);
    for (const name of new Set([
      ...AGY_CREDENTIAL_SECRETS,
      ...FX_CREDENTIAL_SECRETS,
      ...CONNECTOR_NAMES,
      WEBHOOK_SECRET_NAME,
    ])) {
      const res = await set(envId, name, { value: "abcdefgh", plain: true });
      expect(res.status, name).toBe(400);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe("plain_refused");
    }
    expect(rawSecrets()).toEqual([]);
  });

  test("plain is refused on a secret a base profile's MCP server reads", async () => {
    const envId = env();
    const baseProfiles = BaseProfiles.parse({
      main: {
        mcpServers: {
          doop: { url: "https://doop.test/mcp", headers: { Key: "DOOP_KEY" } },
          local: { command: "doop", env: { TOKEN: "LOCAL_TOKEN" } },
        },
      },
    });
    const { set } = liveApp({ ...config, baseProfiles });
    for (const name of ["DOOP_KEY", "LOCAL_TOKEN"]) {
      const res = await set(envId, name, { value: "abcdefgh", plain: true });
      expect(res.status, name).toBe(400);
    }
    expect(rawSecrets()).toEqual([]);
  });

  test("a plain secret a base profile's MCP server now reads is hidden after a restart", async () => {
    const envId = env();
    const stored = liveApp();
    const res = await stored.set(envId, "DOOP_KEY", {
      value: "abcdefgh",
      plain: true,
    });
    expect(res.status).toBe(200);
    expect(liveApp().known.values()).not.toContain("abcdefgh");
    const baseProfiles = BaseProfiles.parse({
      main: {
        mcpServers: {
          doop: { url: "https://doop.test/mcp", headers: { Key: "DOOP_KEY" } },
        },
      },
    });
    const restarted = liveApp({ ...config, baseProfiles }).known;
    expect(restarted.values()).toContain("abcdefgh");
  });

  test("a plain value equal to a connector's id doesn't unhide the id", async () => {
    const envId = env();
    const { known, set } = liveApp();
    await set(envId, "GH_CONN", { connector: "conn-id-0001" });
    await set(envId, "GH_CONN", { value: "conn-id-0001", plain: true });
    expect(known.values()).toContain("conn-id-0001");
  });
});
