import { TOOL_INPUT_MAX, TOOL_INPUT_POST_MAX } from "@sky/shared";
import { describe, expect, test } from "vitest";
import {
  escapedForms,
  KnownSecrets,
  REDACTION_MARGIN,
  redact,
  redactAt,
  redactDeep,
} from "./redact.js";

const secrets = {
  apiKey: "k".repeat(40),
  spritesToken: "sprites-tok-123",
  claudeOauthToken: "claude-oauth-opaque-1",
  publicBaseUrl: "https://sky.internal.example",
  webhookSigningKey: "webhook-signing-key-0123456789abcdef",
  secretEncryptionKey: Buffer.alloc(32, 9),
};
const known = KnownSecrets.fromConfig(secrets).values();

const credentials = [
  ["an Anthropic OAuth token", "sk-ant-oat01-AbCdEf0123456789_xyz-AbCdEf"],
  ["an sk- key", "sk-proj-0123456789abcdefABCDEF"],
  ["a classic GitHub token", `ghp_${"a1B2".repeat(9)}`],
  ["a GitHub OAuth token", `gho_${"a1B2".repeat(9)}`],
  ["a GitHub user-to-server token", `ghu_${"a1B2".repeat(9)}`],
  ["a GitHub App installation token", `ghs_${"a1B2".repeat(9)}`],
  ["a GitHub refresh token", `ghr_${"a1B2".repeat(9)}`],
  ["a fine-grained GitHub token", `github_pat_11ABC${"x9".repeat(20)}`],
  [
    "a JWT",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
  ],
  ["an issued sky key", `sky_${"Ab0_-".repeat(8)}xyz`],
  ["the API key", secrets.apiKey],
  ["the Sprites token", secrets.spritesToken],
  ["the Claude OAuth token", secrets.claudeOauthToken],
  ["the webhook signing key", secrets.webhookSigningKey],
  [
    "the secret encryption key, as base64",
    secrets.secretEncryptionKey.toString("base64"),
  ],
] as const;

test.each(credentials)("scrubs %s and keeps the text around it", (_, token) => {
  expect(redact(`fatal: auth ${token} rejected`, known)).toBe(
    "fatal: auth [redacted] rejected",
  );
});

test.each(credentials)(
  "scrubs %s from every nested object and array string",
  (_, token) => {
    const payload = {
      request: { kind: "question", prompt: `use ${token}` },
      lines: ["ok", `line two ${token}`, [{ deep: `\n${token}` }]],
      count: 3,
      done: false,
      none: null,
    };
    expect(redactDeep(payload, known)).toEqual({
      request: { kind: "question", prompt: "use [redacted]" },
      lines: ["ok", "line two [redacted]", [{ deep: "\n[redacted]" }]],
      count: 3,
      done: false,
      none: null,
    });
  },
);

const tokenShaped = credentials.filter(([, token]) => !known.includes(token));

test.each(tokenShaped)(
  "scrubs %s at the start of a line in JSON text, after its escaped newline",
  (_, token) => {
    const toolInput = JSON.stringify({ command: `cat <<EOF\n${token}\nEOF` });
    expect(redact(toolInput, known)).toBe(
      JSON.stringify({ command: "cat <<EOF\n[redacted]\nEOF" }),
    );
  },
);

test("leaves a near-miss alone after an escaped newline in JSON text", () => {
  const toolInput = JSON.stringify({ content: "- a\ntask-list\nsky_config" });
  expect(redact(toolInput, known)).toBe(toolInput);
});

test.each([
  ["words containing sk-", "task-list and disk-usage-report"],
  ["an sk- prefix too short for a key", "sk-short123"],
  ["a ghp_ prefix too short for a token", "ghp_abc123"],
  ["a sky_ prefix too short for a key", "sky_config_name"],
  ["a two-segment eyJ string", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0"],
  ["the API's public URL", `${secrets.publicBaseUrl}/v1/runs/run_1`],
  ["a prefix of a known value", secrets.spritesToken.slice(0, -1)],
])("leaves a near-miss alone: %s", (_, text) => {
  expect(redactDeep({ nested: [text] }, known)).toEqual({ nested: [text] });
});

test("scrubs extra values the caller names, such as a run's agent token", () => {
  expect(redact("token=agent-tok-xyz&x=1", [...known, "agent-tok-xyz"])).toBe(
    "token=[redacted]&x=1",
  );
});

test("values added after boot are scrubbed too", () => {
  const registry = KnownSecrets.fromConfig(secrets);
  registry.add("env DATABASE_URL", "postgres://u:hunter2@db/x");
  expect(redact("connect postgres://u:hunter2@db/x", registry.values())).toBe(
    "connect [redacted]",
  );
});

describe("JSON escape forms from other encoders", () => {
  // a JSON `\uXXXX` escape as literal text, as an encoder prints it
  const u = (...hex: string[]) => hex.map((h) => `${"\\"}u${h}`).join("");
  const slash = `${"\\"}/`;
  const url = "postgresql://u:p@h/db?sslmode=require&channel_binding=require";
  const wrapped = (s: string) => JSON.stringify(s).slice(1, -1);
  const goUrl = `postgresql://u:p@h/db?sslmode=require${u("0026")}channel_binding=require`;

  test("scrubs a value Go's encoder wrote with & escaped", () => {
    expect(redact(`{"DB":"${goUrl}"}`, [url])).toBe(`{"DB":"[redacted]"}`);
  });

  test("scrubs <, > and U+2028 in Go's form", () => {
    const value = "pw<one>two\u2028three-four";
    const printed = `{"v":"pw${u("003c")}one${u("003e")}two${u("2028")}three-four"}`;
    expect(redact(printed, [value])).toBe(`{"v":"[redacted]"}`);
  });

  test("scrubs U+2029 in Go's form", () => {
    const value = "para\u2029graph-secret";
    expect(redact(`x ${"para"}${u("2029")}graph-secret y`, [value])).toBe(
      "x [redacted] y",
    );
  });

  test("scrubs a non-ASCII value in the ASCII-only form", () => {
    const value = "p\u00e4ssw\u00f6rd-\u65e5\u672c-\u{1F600}-end";
    const printed = `{"v": "p${u("00e4")}ssw${u("00f6")}rd-${u("65e5", "672c")}-${u("d83d", "de00")}-end"}`;
    expect(redact(printed, [value])).toBe(`{"v": "[redacted]"}`);
  });

  test("scrubs a value with / in the slash-escaped form", () => {
    const value = "https://user:pw@host/path/db";
    const printed = `{"v":"https:${slash}${slash}user:pw@host${slash}path${slash}db"}`;
    expect(redact(printed, [value])).toBe(`{"v":"[redacted]"}`);
  });

  test("scrubs a value with / and a non-ASCII character as PHP writes it", () => {
    const value = "https://host/p\u00e4th/secret-db";
    const printed = `{"v":"https:${slash}${slash}host${slash}p${u("00e4")}th${slash}secret-db"}`;
    expect(redact(printed, [value])).toBe(`{"v":"[redacted]"}`);
  });

  test("scrubs a value in JSON tool output nested in an event object", () => {
    const toolOutput = `{"env":{"DB":"${goUrl}","MODE":"prod"}}`;
    const event = { type: "claude.PostToolUse", data: { output: toolOutput } };
    expect(redactDeep(event, [url])).toEqual({
      type: "claude.PostToolUse",
      data: { output: `{"env":{"DB":"[redacted]","MODE":"prod"}}` },
    });
  });

  test("scrubs forms inside tool output that is itself stringified JSON", () => {
    const goOutput = JSON.stringify({ stdout: `{"DB":"${goUrl}"}` });
    expect(redact(goOutput, [url])).toBe(
      `{"stdout":"{\\"DB\\":\\"[redacted]\\"}"}`,
    );
    const value = "https://user:pw@host/path/db";
    const phpOutput = JSON.stringify({
      stdout: `{"v":"https:${slash}${slash}user:pw@host${slash}path${slash}db"}`,
    });
    expect(redact(phpOutput, [value])).toBe(
      `{"stdout":"{\\"v\\":\\"[redacted]\\"}"}`,
    );
  });

  test("lists each distinct escaped form once, single and double, never the raw value", () => {
    expect(escapedForms("plain-secret-value")).toEqual([]);
    expect(escapedForms(url)).toEqual([
      goUrl,
      `postgresql:${slash}${slash}u:p@h${slash}db?sslmode=require&channel_binding=require`,
      wrapped(goUrl),
      wrapped(
        `postgresql:${slash}${slash}u:p@h${slash}db?sslmode=require&channel_binding=require`,
      ),
    ]);
  });

  test("leaves text with no secret unchanged", () => {
    const text = `{"a":"x${u("0026")}y","b":"https:${slash}${slash}example.test"}`;
    expect(redact(text, [url])).toBe(text);
  });
});

test("values shorter than 8 characters are never registered", () => {
  const registry = KnownSecrets.fromConfig({ ...secrets, spritesToken: "abc" });
  registry.add("env FLAG", "true");
  expect(registry.values()).not.toContain("abc");
  expect(registry.values()).not.toContain("true");
  expect(redact("abc is true", registry.values())).toBe("abc is true");
});

test("a removed value is no longer scrubbed", () => {
  const registry = new KnownSecrets();
  registry.add("run:run_1:TOKEN", "held-for-a-while");
  registry.remove("run:run_1:TOKEN");
  expect(redact("held-for-a-while", registry.values())).toBe(
    "held-for-a-while",
  );
});

test("a runner's tool input post cap is the stored cap plus the redaction margin", () => {
  expect(REDACTION_MARGIN).toBe(TOOL_INPUT_POST_MAX - TOOL_INPUT_MAX);
});

describe("redactAt", () => {
  const long = "a-long-secret-value-0123456789";
  const short = "abc12";

  test("gives the same text as redact, a token pattern and an escaped form included", () => {
    const text = `x ${long} y "${JSON.stringify(`${long}"`).slice(1, -1)}" ${short} sk-${"q".repeat(20)} z`;
    expect(redactAt(text, [long, short], 0).text).toBe(
      redact(text, [long, short]),
    );
  });

  test("shifts an offset past every replacement before it, whether it shrank or grew", () => {
    const text = `${long}-${short}-tail`;
    const at = text.indexOf("tail");
    const out = redactAt(text, [long, short], at);
    expect(out.text).toBe("[redacted]-[redacted]-tail");
    expect(out.text.slice(out.at)).toBe("tail");
  });

  test("puts an offset a match covers at the start of its [redacted], and leaves one before every match alone", () => {
    const text = `head ${long} rest`;
    const inside = redactAt(text, [long], text.indexOf(long) + 7);
    expect(inside.text.slice(inside.at)).toBe("[redacted] rest");
    expect(redactAt(text, [long], 3).at).toBe(3);
  });
});
