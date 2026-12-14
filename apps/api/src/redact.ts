import { EVENT_TEXT_MAX, truncationMarker } from "@sky/shared";
import type { Config } from "./config.js";

/** What `redact` puts in place of each match. */
export const REDACTED = "[redacted]";

// shorter values would shred ordinary text wherever they happen to occur
const MIN_KNOWN_LENGTH = 8;

// a token starts after a non-word character, which keeps words like "task-list" (which contains "sk-")
// out of the sk- match, or after a JSON escape such as `\n`: in JSON text, such as a tool's `input`, a
// token at the start of a line follows `\n`, and `\b` sees no boundary between that `n` and the token
const tokenStart = String.raw`(?:(?<![0-9A-Za-z_])|(?<=\\[nrt]))`;
const token = (body: string) => new RegExp(tokenStart + body, "g");
const tokenPatterns = [
  token("sk-ant-oat[0-9A-Za-z_-]+"),
  token("sk-[0-9A-Za-z_-]{16,}"),
  token("gh[pousr]_[0-9A-Za-z]{20,}"),
  token("github_pat_[0-9A-Za-z_]{20,}"),
  token("sky_[0-9A-Za-z_-]{20,}"),
  // a Google OAuth access token, which fx refreshes during a run
  token("ya29\\.[0-9A-Za-z_-]{20,}"),
  // a Google OAuth refresh token, which agy's token file may hold beside the access token
  token("1//[0-9A-Za-z_-]{20,}"),
  token(String.raw`eyJ[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+`),
];

/** The exact secret values this process holds, which `redact` scrubs wherever they appear. */
export class KnownSecrets {
  readonly #values = new Map<string, string>();
  // each environment's lowercased `owner/name`
  readonly #repos = new Map<string, string>();

  static fromConfig(
    config: Pick<
      Config,
      | "apiKey"
      | "spritesToken"
      | "claudeOauthToken"
      | "webhookSigningKey"
      | "secretEncryptionKey"
    > &
      Partial<
        Pick<
          Config,
          | "claudeOauthTokens"
          | "anthropicApiKey"
          | "anthropicApiKeys"
          | "spritesTokenBeta"
        >
      >,
  ): KnownSecrets {
    const secrets = new KnownSecrets();
    secrets.add("SKY_API_KEY", config.apiKey);
    secrets.add("SPRITES_TOKEN", config.spritesToken);
    if (config.spritesTokenBeta) {
      secrets.add("SPRITES_TOKEN_BETA", config.spritesTokenBeta);
    }
    secrets.add("CLAUDE_CODE_OAUTH_TOKEN", config.claudeOauthToken);
    for (const [name, token] of Object.entries(
      config.claudeOauthTokens ?? {},
    )) {
      secrets.add(`CLAUDE_OAUTH_TOKEN_${name}`, token);
    }
    if (config.anthropicApiKey) {
      secrets.add("SKY_ANTHROPIC_API_KEY", config.anthropicApiKey);
    }
    for (const [name, key] of Object.entries(config.anthropicApiKeys ?? {})) {
      secrets.add(`SKY_ANTHROPIC_API_KEY_${name}`, key);
    }
    secrets.add("WEBHOOK_SIGNING_KEY", config.webhookSigningKey);
    secrets.add(
      "SECRET_ENCRYPTION_KEY",
      config.secretEncryptionKey.toString("base64"),
    );
    return secrets;
  }

  /** Registers `value` under `name`, replacing that name's previous value; a value under 8 characters is ignored. */
  add(name: string, value: string): void {
    if (value.length >= MIN_KNOWN_LENGTH) this.#values.set(name, value);
  }

  remove(name: string): void {
    this.#values.delete(name);
  }

  /** Drops every value registered under a name that starts with `prefix`. */
  removePrefix(prefix: string): void {
    for (const name of this.#values.keys()) {
      if (name.startsWith(prefix)) this.#values.delete(name);
    }
  }

  /** Drops the values equal to `value` registered under a name that starts with `prefix`, keeping the rest. */
  removeValue(prefix: string, value: string): void {
    for (const [name, held] of this.#values) {
      // a connector's id is always hidden, so its key is never the one dropped
      if (name.includes(":connector:")) continue;
      if (name.startsWith(prefix) && held === value) this.#values.delete(name);
    }
  }

  /**
   * Sets an environment's repo (`owner/name`, or none), whose owner, name and any part of them are public:
   * a registered value that matches one stays registered but is left in the text by `redact`.
   */
  setRepo(envId: string, repo: string | null): void {
    if (repo === null || repo === "") this.#repos.delete(envId);
    else this.#repos.set(envId, repo.toLowerCase());
  }

  removeRepo(envId: string): void {
    this.#repos.delete(envId);
  }

  /** Whether `value` is, ignoring case, a part of an environment's repo: whole, or a run of its `/`, `-`, `_`, `.` separated words. */
  isPublic(value: string): boolean {
    const wanted = value.toLowerCase();
    for (const repo of this.#repos.values()) {
      for (
        let at = repo.indexOf(wanted);
        at !== -1;
        at = repo.indexOf(wanted, at + 1)
      ) {
        const end = at + wanted.length;
        if (
          (at === 0 || !wordChar.test(repo.charAt(at - 1))) &&
          (end === repo.length || !wordChar.test(repo.charAt(end)))
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /** The values `redact` scrubs: every registered value that isn't part of an environment's repo name. */
  values(): string[] {
    return [...this.#values.values()].filter((value) => !this.isPublic(value));
  }
}

const wordChar = /[0-9a-z]/i;

// the characters Go's `encoding/json` escapes beyond `JSON.stringify`: `&`, `<`, `>`, U+2028 and U+2029
const goEscapable = new RegExp(
  `[&<>${String.fromCharCode(0x2028, 0x2029)}]`,
  "g",
);
const nonAscii = new RegExp(
  `[${String.fromCharCode(0x80)}-${String.fromCharCode(0xffff)}]`,
  "g",
);
const unicodeEscape = (c: string) =>
  `${"\\"}u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;

/**
 * The forms `secret` takes inside JSON text, without the surrounding quotes, other than the raw value:
 * - `JSON.stringify`'s: `"`, `\` and control characters escaped
 * - Go's: those plus `&`, `<`, `>`, U+2028 and U+2029 as `\uXXXX`
 * - Python's default: every non-ASCII code unit as `\uXXXX`
 * - PHP's default: `/` as `\/`, together with the ASCII-only escapes
 * Each of these also appears escaped a second time, when a tool's response (`{"stdout": ...}`) is
 * stringified into the event's output. Duplicates are dropped.
 */
export function escapedForms(secret: string): string[] {
  const base = JSON.stringify(secret).slice(1, -1);
  const ascii = base.replace(nonAscii, unicodeEscape);
  const once = [
    base,
    base.replace(goEscapable, unicodeEscape),
    ascii,
    base.replaceAll("/", String.raw`\/`),
    ascii.replaceAll("/", String.raw`\/`),
  ];
  // escaping once more doubles every backslash in these forms
  const forms = new Set([
    ...once,
    ...once.map((form) => JSON.stringify(form).slice(1, -1)),
  ]);
  forms.delete(secret);
  return [...forms];
}

/**
 * What `redact`, `redactAt` and `redactSpans` replace, in order: each known value and its escaped forms,
 * longest value first, then the token patterns. Longest first so that a value inside another (a password
 * inside a `DATABASE_URL`) can't break up the longer one before it is matched. Exported for the tests that
 * pin these steps and check `redactAt`'s offsets against an independent mapping.
 */
export function* redactionSteps(
  known: readonly string[],
): Generator<string | RegExp> {
  for (const secret of [...known].sort((a, b) => b.length - a.length)) {
    if (!secret) continue;
    yield secret;
    yield* escapedForms(secret);
  }
  yield* tokenPatterns;
}

/** Scrubs credential-shaped strings and every `known` value from text bound for storage, an API response or a log. */
export function redact(text: string, known: readonly string[]): string {
  let out = text;
  for (const step of redactionSteps(known)) {
    out =
      typeof step === "string"
        ? out.split(step).join(REDACTED)
        : out.replace(step, REDACTED);
  }
  return out;
}

// the matches one of `redactionSteps` makes in `out`, left to right and without overlap, as `split` and a
// global `replace` find them
function stepSpans(out: string, step: string | RegExp): [number, number][] {
  const spans: [number, number][] = [];
  if (typeof step === "string") {
    for (
      let i = out.indexOf(step);
      i >= 0;
      i = out.indexOf(step, i + step.length)
    ) {
      spans.push([i, i + step.length]);
    }
  } else {
    for (const m of out.matchAll(step))
      spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

/**
 * The spans of `text` that `redact` replaces, in `text`'s own offsets: each match of each step, mapped back
 * through the replacements the steps before it made (a match over an earlier `[redacted]` covers all of
 * what that one replaced), in order and merged where they overlap or touch.
 */
export function redactSpans(
  text: string,
  known: readonly string[],
): [number, number][] {
  let out = text;
  // for each character of `out`, the span of `text` it stands for: one character, or a replaced span
  let from = Array.from({ length: text.length }, (_, i) => i);
  let to = from.map((i) => i + 1);
  let marked = from.map(() => false);
  for (const step of redactionSteps(known)) {
    const spans = stepSpans(out, step);
    if (spans.length === 0) continue;
    const nextFrom: number[] = [];
    const nextTo: number[] = [];
    const nextMarked: boolean[] = [];
    const parts: string[] = [];
    let i = 0;
    for (const [start, end] of spans) {
      parts.push(out.slice(i, start), REDACTED);
      nextFrom.push(...from.slice(i, start));
      nextTo.push(...to.slice(i, start));
      nextMarked.push(...marked.slice(i, start));
      const lo = Math.min(...from.slice(start, end));
      const hi = Math.max(...to.slice(start, end));
      for (let k = 0; k < REDACTED.length; k++) {
        nextFrom.push(lo);
        nextTo.push(hi);
        nextMarked.push(true);
      }
      i = end;
    }
    parts.push(out.slice(i));
    nextFrom.push(...from.slice(i));
    nextTo.push(...to.slice(i));
    nextMarked.push(...marked.slice(i));
    out = parts.join("");
    from = nextFrom;
    to = nextTo;
    marked = nextMarked;
  }
  const spans: [number, number][] = [];
  for (let k = 0; k < out.length; k++) {
    if (!marked[k]) continue;
    const span: [number, number] = [from[k] ?? 0, to[k] ?? 0];
    const last = spans.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else spans.push(span);
  }
  return spans;
}

/**
 * `redact`, also reporting where offset `at` of `text` lands in the result: shifted by every replacement
 * that ends at or before it, and at the start of the `[redacted]` that replaced a match covering it.
 */
export function redactAt(
  text: string,
  known: readonly string[],
  at: number,
): { text: string; at: number } {
  let out = text;
  let pos = at;
  for (const step of redactionSteps(known)) {
    const spans = stepSpans(out, step);
    if (spans.length === 0) continue;
    let shift = 0;
    let covered: number | undefined;
    for (const [start, end] of spans) {
      if (start >= pos) break;
      if (end > pos) {
        covered = start + shift;
        break;
      }
      shift += REDACTED.length - (end - start);
    }
    pos = covered ?? pos + shift;
    out =
      typeof step === "string"
        ? out.split(step).join(REDACTED)
        : out.replace(step, REDACTED);
  }
  return { text: out, at: pos };
}

/**
 * Raw output kept past a tail's bound, so the tail is taken only after redaction: a secret or token
 * up to this long that the raw cut splits leaves its fragment in this margin, which the tail drops.
 * Past every credential the API mints or holds; an env secret's value has no length cap.
 */
export const REDACTION_MARGIN = 8_192;

/** `text` cut to `max`, marking how much it dropped. */
export const cut = (text: string, max: number) =>
  text.length > max
    ? text.slice(0, max) + truncationMarker(text.length - max)
    : text;

/**
 * `text` redacted by `known`, then cut to `EVENT_TEXT_MAX` with the truncation marker: cut only after
 * redaction, so a cut can't split a secret out of its match. For text from a sprite that an event stores.
 */
export const eventText = (text: string, known: readonly string[]) =>
  cut(redact(text, known), EVENT_TEXT_MAX);

/** `redact` applied to every string leaf of a JSON value, object and array nesting included. */
export function redactDeep<T>(value: T, known: readonly string[]): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redact(v, known);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).map(([k, inner]) => [k, walk(inner)]),
      );
    }
    return v;
  };
  return walk(value) as T;
}
