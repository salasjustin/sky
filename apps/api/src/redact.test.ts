import { TOOL_INPUT_MAX, TOOL_INPUT_POST_MAX } from "@sky/shared";
import { describe, expect, test } from "vitest";
import {
  escapedForms,
  KnownSecrets,
  REDACTION_MARGIN,
  redact,
  redactAt,
  redactDeep,
  redactionSteps,
  redactSpans,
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

/**
 * An independent `redactAt`: the text as characters, each carrying the span of `text` it came from. A
 * replacement's `[redacted]` carries the whole span it replaced, so an offset lands at the first character
 * whose span ends past it. The matches are found as `redact` finds them; the offset arithmetic is not shared.
 */
function mappedByOracle(text: string, known: readonly string[], at: number) {
  type Piece = { ch: string; from: number; to: number };
  let pieces: Piece[] = [...text.split("")].map((ch, i) => ({
    ch,
    from: i,
    to: i + 1,
  }));
  for (const step of redactionSteps(known)) {
    const s = pieces.map((p) => p.ch).join("");
    const spans: [number, number][] = [];
    if (typeof step === "string") {
      for (
        let i = s.indexOf(step);
        i >= 0;
        i = s.indexOf(step, i + step.length)
      ) {
        spans.push([i, i + step.length]);
      }
    } else {
      for (const m of s.matchAll(step))
        spans.push([m.index, m.index + m[0].length]);
    }
    const next: Piece[] = [];
    let i = 0;
    for (const [start, end] of spans) {
      next.push(...pieces.slice(i, start));
      const replaced = pieces.slice(start, end);
      const from = Math.min(...replaced.map((p) => p.from));
      const to = Math.max(...replaced.map((p) => p.to));
      for (const ch of "[redacted]") next.push({ ch, from, to });
      i = end;
    }
    next.push(...pieces.slice(i));
    pieces = next;
  }
  const landed = pieces.findIndex((p) => p.to > at);
  return {
    text: pieces.map((p) => p.ch).join(""),
    at: landed < 0 ? pieces.length : landed,
  };
}

describe("redactAt against an independent mapping", () => {
  // a small seeded generator, so a failure names a case that reproduces
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const values = [
    "s3cr3t-value-ABCDEFGH",
    "ab3",
    "xy",
    'qu"o\\te-val',
    "ted]ab3",
  ];
  const pieces = [
    ...values,
    ...values.map((v) => v.slice(1)),
    ...values.map((v) => v.slice(0, -1)),
    JSON.stringify('qu"o\\te-val').slice(1, -1),
    "[redacted]",
    "redacted]",
    `sk-${"Q".repeat(16)}`,
    `ghp_${"z".repeat(20)}`,
    " ",
    "\n",
    "-",
    "a",
    "b3",
  ];

  test("gives redact's text and the same offset, at every offset of 1,000 generated mixes", () => {
    const next = random(274);
    for (let n = 0; n < 1_000; n++) {
      const text = Array.from(
        { length: 1 + Math.floor(next() * 8) },
        () => pieces[Math.floor(next() * pieces.length)] ?? "",
      ).join("");
      const known = values.filter(() => next() < 0.6);
      if (next() < 0.5) known.reverse();
      const expected = redact(text, known);
      for (let at = 0; at <= text.length; at++) {
        const got = redactAt(text, known, at);
        const want = mappedByOracle(text, known, at);
        expect(want.text, `oracle text, case ${n}`).toBe(expected);
        expect(
          got,
          `case ${n}: ${JSON.stringify({ text, known, at })}`,
        ).toEqual(want);
      }
    }
  });

  const secret = "SECRET-value";
  test.each([
    [
      "at a match's start",
      `ab ${secret} cd`,
      [secret],
      3,
      "ab [redacted] cd",
      3,
    ],
    [
      "at a match's end",
      `ab ${secret} cd`,
      [secret],
      3 + secret.length,
      "ab [redacted] cd",
      13,
    ],
    ["inside a match", `ab ${secret} cd`, [secret], 7, "ab [redacted] cd", 3],
    [
      "between two adjacent matches",
      `${secret}${secret}!`,
      [secret],
      secret.length,
      "[redacted][redacted]!",
      10,
    ],
    [
      "inside the second of two adjacent matches",
      `${secret}${secret}!`,
      [secret],
      secret.length + 4,
      "[redacted][redacted]!",
      10,
    ],
    [
      "past both of two adjacent matches",
      `${secret}${secret}!`,
      [secret],
      2 * secret.length,
      "[redacted][redacted]!",
      20,
    ],
    [
      "in a secret that overlaps a literal [redacted] in the input",
      "x [redacted]ab3 y",
      ["ted]ab3"],
      12,
      "x [redac[redacted] y",
      8,
    ],
  ] as const)("an offset %s", (_, text, known, at, out, mapped) => {
    expect(redactAt(text, known, at)).toEqual({ text: out, at: mapped });
  });
});

describe("redactionSteps", () => {
  test("yields each known value longest first, each followed by its escaped forms, then the token patterns in order", () => {
    // `qu"o\te-val`, escaped once as JSON writes it and once more, as a tool's response is
    const quoted = String.raw`qu"o\te-val`;
    const tokenStart = String.raw`(?:(?<![0-9A-Za-z_])|(?<=\\[nrt]))`;
    const token = (body: string) => new RegExp(tokenStart + body, "g");
    expect([...redactionSteps([quoted, "ab3", "a-longer-value"])]).toEqual([
      "a-longer-value",
      quoted,
      String.raw`qu\"o\\te-val`,
      String.raw`qu\\\"o\\\\te-val`,
      "ab3",
      token("sk-ant-oat[0-9A-Za-z_-]+"),
      token("sk-[0-9A-Za-z_-]{16,}"),
      token("gh[pousr]_[0-9A-Za-z]{20,}"),
      token("github_pat_[0-9A-Za-z_]{20,}"),
      token("sky_[0-9A-Za-z_-]{20,}"),
      token(String.raw`ya29\.[0-9A-Za-z_-]{20,}`),
      token("1//[0-9A-Za-z_-]{20,}"),
      token(String.raw`eyJ[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+`),
    ]);
  });

  test("a password that is also a known value doesn't break up the DATABASE_URL that holds it", () => {
    const password = "hunter2hunter2";
    const url = `postgres://app:${password}@db.internal:5432/app`;
    const text = `connecting to ${url} as app (password ${password})`;
    // in either order an environment may list them: the shorter first fails with no sort, the longer first
    // fails with a shortest-first sort
    for (const known of [
      [password, url],
      [url, password],
    ]) {
      const out = redact(text, known);
      expect(out).toBe("connecting to [redacted] as app (password [redacted])");
      expect(out).not.toContain(password);
      expect(out).not.toContain("postgres://");
      expect(redactAt(text, known, text.indexOf(" as app")).text).toBe(out);
    }
  });
});

describe("redactSpans", () => {
  test("gives each match's span of the text it was given, merged where they touch", () => {
    expect(redactSpans("a SECRET b SECRET", ["SECRET"])).toEqual([
      [2, 8],
      [11, 17],
    ]);
    // two values side by side are one span
    expect(redactSpans("xAAAABBBBy", ["AAAA", "BBBB"])).toEqual([[1, 9]]);
    expect(redactSpans("nothing here", ["SECRET"])).toEqual([]);
  });

  test("maps a later step's match over an earlier [redacted] back to all that both replaced", () => {
    // `AAAA-BBBB` goes first, the longer; then `ted]x` matches the end of its `[redacted]` and the `x` after
    // it, and that match stands for the whole of `AAAA-BBBB` and the `x`
    const text = "<AAAA-BBBBx>";
    expect(redactSpans(text, ["AAAA-BBBB", "ted]x"])).toEqual([[1, 11]]);
    expect(redact(text, ["AAAA-BBBB", "ted]x"])).toBe("<[redac[redacted]>");
  });

  test("covers every character redact replaces, over the generated mixes", () => {
    // replacing each span with one marker leaves nothing for redact to find
    const values = ["s3cr3t-value-ABCDEFGH", "ab3", "xy", 'qu"o\\te-val'];
    const texts = [
      "s3cr3t-value-ABCDEFGH ab3 xy",
      "abab3xyxy",
      `q ${JSON.stringify('qu"o\\te-val').slice(1, -1)} sk-${"Q".repeat(16)}`,
    ];
    for (const text of texts) {
      let out = "";
      let at = 0;
      for (const [from, to] of redactSpans(text, values)) {
        out += `${text.slice(at, from)}[redacted]`;
        at = to;
      }
      out += text.slice(at);
      expect(redact(out, values)).toBe(out);
    }
  });
});

test("redactSpans takes a self-overlapping value's matches without overlap, as redact does", () => {
  // ten `a` hold one `aaaaaaaa` from the start, then two left over: one span, not three overlapping ones
  expect(redactSpans("aaaaaaaaaa", ["aaaaaaaa"])).toEqual([[0, 8]]);
  expect(redact("aaaaaaaaaa", ["aaaaaaaa"])).toBe("[redacted]aa");
  expect(redactSpans("aaaaaaaaaaaaaaaaa", ["aaaaaaaa"])).toEqual([[0, 16]]);
});
