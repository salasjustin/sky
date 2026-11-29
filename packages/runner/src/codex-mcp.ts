import type { BaseProfileMcpServer } from "@sky/shared";
import { BROKER_SOCKET_ENV, BROKER_TOKEN_ENV } from "./broker.js";

/** The MCP server name Sky's own publish and sync tools hold in `config.toml`; a base-profile server can't take it. */
export const SKY_TOOLS_SERVER = "sky";

/** The env vars Codex passes the `sky` server (`env_vars`), by name, and keeps out of its commands' env. */
export const TOOLS_SOCKET_ENV = "SKY_TOOLS_SOCKET";
export const TOOLS_SECRET_ENV = "SKY_TOOLS_SECRET";
/** Names the runner's own channels use: no base-profile server is handed what they hold. */
const CHANNEL_NAMES = new Set([
  TOOLS_SOCKET_ENV,
  TOOLS_SECRET_ENV,
  BROKER_SOCKET_ENV,
  BROKER_TOKEN_ENV,
]);

/** A quote, backslash or control character: refused in a name or url, escaped in a command or arg. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const HOSTILE = /["\\\u0000-\u001f\u007f]/;

/** A lone surrogate, which no TOML string can hold: under `u` a paired one is a single code point, not `Cs`. `isWellFormed` is ES2024, past the repo's lib. */
const LONE_SURROGATE = /\p{Cs}/u;

const unsafeName = (value: string): boolean =>
  HOSTILE.test(value) || LONE_SURROGATE.test(value);

const ESCAPES: Record<string, string> = {
  '"': '\\"',
  "\\": "\\\\",
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\f": "\\f",
  "\r": "\\r",
};

/** `value` as a TOML basic string; the caller refuses a lone surrogate first. */
export const tomlString = (value: string): string =>
  `"${value.replace(
    new RegExp(HOSTILE.source, "g"),
    (char) =>
      ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )}"`;

/**
 * The base profile's MCP servers as `[mcp_servers.<name>]` tables for Codex's `config.toml`, one
 * string of lines each. The file holds names only: an http header names the env var Codex reads its
 * value from at request time (`env_http_headers`), a stdio server names the env vars Codex passes
 * through (`env_vars`). Every server asks per tool call (`default_tools_approval_mode = "prompt"`),
 * so Sky's approval policy sees each call, as it does on Claude Code runs.
 *
 * The tables depend on `profile` and `withheld` alone, never on `env`, so every run of a profile
 * writes the same file: a server whose secret isn't in `env` is still written, and named in
 * `unresolved` for the run to turn off on its own Codex (`codexRunOverrides`). One that can't be
 * written safely is left out and named in `refused`: a name or url holding a quote, backslash,
 * control character or lone surrogate, a command or arg holding a lone surrogate (the rest is
 * escaped), a stdio server whose env var is passed under another name than its secret's (Codex's
 * `env_vars` can't rename), or a server naming a secret in `withheld`, which Sky keeps from Codex's
 * servers.
 */
export function codexMcpTables(
  profile: Record<string, BaseProfileMcpServer>,
  env: NodeJS.ProcessEnv,
  withheld: readonly string[] = [],
): {
  tables: string[][];
  unresolved: { server: string; secrets: string[] }[];
  refused: { server: string; why: string }[];
} {
  const tables: string[][] = [];
  const unresolved: { server: string; secrets: string[] }[] = [];
  const refused: { server: string; why: string }[] = [];
  for (const [name, server] of Object.entries(profile)) {
    const isStdio = "command" in server;
    const refs = isStdio ? server.env : server.headers;
    if (unsafeName(name)) {
      refused.push({ server: JSON.stringify(name), why: "its name" });
      continue;
    }
    if (name === SKY_TOOLS_SERVER) {
      refused.push({
        server: name,
        why: "its name, which Sky's own publish and sync tools hold",
      });
      continue;
    }
    if (!isStdio && unsafeName(server.url)) {
      refused.push({ server: name, why: "its url" });
      continue;
    }
    const names = Object.keys(refs);
    if ([...names, ...Object.values(refs)].some(unsafeName)) {
      refused.push({ server: name, why: "a name it passes" });
      continue;
    }
    if ([...names, ...Object.values(refs)].some((n) => CHANNEL_NAMES.has(n))) {
      refused.push({
        server: name,
        why: "a secret name Sky's own publish and sync channels use",
      });
      continue;
    }
    if (Object.values(refs).some((secret) => withheld.includes(secret))) {
      refused.push({
        server: name,
        why: "a secret Sky keeps from Codex's servers",
      });
      continue;
    }
    if (
      isStdio &&
      [server.command, ...server.args].some((part) => LONE_SURROGATE.test(part))
    ) {
      refused.push({ server: name, why: "its command or an arg" });
      continue;
    }
    if (
      isStdio &&
      Object.entries(refs).some(([key, secret]) => key !== secret)
    ) {
      refused.push({
        server: name,
        why: "an env var it names under another name than its secret's",
      });
      continue;
    }
    const absent = [
      ...new Set(Object.values(refs).filter((secret) => !env[secret])),
    ];
    if (absent.length > 0) unresolved.push({ server: name, secrets: absent });
    const head = [`[mcp_servers."${name}"]`];
    tables.push([
      ...head,
      ...(isStdio
        ? [
            `command = ${tomlString(server.command)}`,
            `args = [${server.args.map(tomlString).join(",")}]`,
            ...(names.length > 0
              ? [
                  `env_vars = [${Object.values(refs).map(tomlString).join(",")}]`,
                ]
              : []),
          ]
        : [
            `url = "${server.url}"`,
            ...(names.length > 0
              ? [
                  `env_http_headers = { ${Object.entries(refs)
                    .map(([header, secret]) => `"${header}" = "${secret}"`)
                    .join(", ")} }`,
                ]
              : []),
          ]),
      'default_tools_approval_mode = "prompt"',
      "",
    ]);
  }
  return { tables, unresolved, refused };
}

/** The warning for servers turned off for this run because a secret they name isn't in its env: names only. */
export const codexUnresolvedWarning = (
  unresolved: { server: string; secrets: string[] }[],
): string =>
  `base-profile MCP server${unresolved.length === 1 ? "" : "s"} not passed to this session, secret not set in this run: ${unresolved.map((u) => `${u.server} (${u.secrets.join(", ")})`).join("; ")}. Set each named secret on the environment with sky secret set.`;

/** The warning for servers left out of Codex's config because they can't be written safely or name what Codex can't be given (`refused`). */
export const codexRefusedWarning = (
  refused: { server: string; why: string }[],
): string =>
  `base-profile MCP server${refused.length === 1 ? "" : "s"} not passed to this session, unsafe or unsupported for Codex: ${refused.map((r) => `${r.server} (${r.why})`).join("; ")}.`;
