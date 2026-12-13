import { randomUUID } from "node:crypto";
import { type Db, type environmentFailureSteps, environments } from "@sky/db";
import {
  type BaseProfile,
  type EnvironmentId,
  type EnvironmentStatus,
  type SpritesVersion,
  V2_DEFAULT_CPUS,
  V2_DEFAULT_MEMORY_GB,
} from "@sky/shared";
import { eq, sql } from "drizzle-orm";
import { storeEnv } from "./base-profile.js";
import { ensureMemoryCap } from "./cgroup.js";
import type { Config } from "./config.js";
import { liveEvents } from "./live-events.js";
import { type KnownSecrets, REDACTION_MARGIN, redact } from "./redact.js";
import { cloneUrl } from "./remote.js";
import type { BundleInstaller } from "./runner-bundle.js";
import {
  hasConnectorSecret,
  openEnvSecrets,
  redactableSecrets,
} from "./secrets.js";
import { createSemaphore } from "./semaphore.js";
import {
  baseSpriteLabels,
  checkpointSprite,
  ensureSprite,
  execInSprite,
  execLogged,
  type SpriteOps,
  spriteNameIn,
  writeSpriteFile,
} from "./sprites.js";

export const WORKSPACE_DIR = "/workspace";
// A Sprites 2 sprite's image has no /workspace, and / belongs to root. Its user has passwordless sudo,
// so the directory is made and given to that user, once, before anything is put under it.
export const ENSURE_WORKSPACE = `[ -w ${WORKSPACE_DIR} ] || sudo install -d -o "$(id -u)" -g "$(id -g)" ${WORKSPACE_DIR}`;
export const REPO_DIR = "/workspace/repo";
// the runner's worktrees point at the clone, so they move aside with it
export const WORKTREES_DIR = "/workspace/worktrees";
// Where a provisioning run moves the previous repo and worktrees instead of deleting them: a rename is
// instant on one filesystem, while deleting the ~930k-file node_modules of one environment, at the 5 files/s
// measured on its sprite, outlasted the step's one-minute bound on every retry
export const TRASH_DIR = "/workspace/.sky-trash";
// How many moved-aside trees (one entry per run that had something to move) the cleanup leaves. One: a tree
// can hold a whole checkout with node_modules, and a second beside the live repo and the clone in progress
// can fill a 20 GiB volume.
export const TRASH_KEEP = 1;
const TRASH_LOG = "/tmp/sky-trash.log";
// `sh -c <this> sh <trash> <entry> <path…>`: each path that exists moves into <trash>/<entry>/, which a run
// with nothing to move never creates, so an empty run cannot push a real tree out of the kept entry
export const MOVE_ASIDE = `trash=$1; entry=$2; shift 2; mkdir -p "$trash" || exit 1; for p; do if [ -e "$p" ] || [ -L "$p" ]; then mkdir -p "$trash/$entry" && mv -- "$p" "$trash/$entry/" || exit 1; fi; done`;
// run as `nohup sh -c <this> sh <trash> <keep>`: entry names start with a fixed-width epoch, so `sort -r` lists
// the newest first, the <keep> newest are skipped, and every other entry is removed as a child of <trash>
export const PRUNE_TRASH = `cd "$1" || exit 0; ls -1 | sort -r | tail -n +$(($2 + 1)) | while read -r e; do rm -rf -- "./$e"; done`;
export const RUNNER_DIR = "/opt/sky";
export const RUNNER = `${RUNNER_DIR}/runner.mjs`;
// = the version in packages/runner/package.json; the runner bundle leaves the SDK external
const RUNNER_SDK = "@anthropic-ai/claude-agent-sdk@0.3.312";
// = CODEX_VERSION in packages/runner/src/codex.ts: the Codex version a Codex run drives
const CODEX_VERSION = "0.172.0";
const RUNNER_CODEX = `@openai/codex@${CODEX_VERSION}`;
// no --omit=optional: the SDK ships the Claude Code binary as a platform-specific optional dep, and
// Codex its own binary the same way
const installRunnerSdk = `[ -w ${RUNNER_DIR} ] || sudo install -d -o "$(id -u)" -g "$(id -g)" ${RUNNER_DIR}; npm install --prefix ${RUNNER_DIR} --no-audit --no-fund ${RUNNER_SDK} ${RUNNER_CODEX}`;
// exits 0 when CODEX_BIN is already the pinned version, 3 when npm had to install it beside the SDK,
// 1 otherwise; under a lock, so two launches on one sprite don't run npm over each other.
// Touches nothing but the runner dir's node_modules: no reprovision, no worktree
const CODEX_PACKAGE = `${RUNNER_DIR}/node_modules/@openai/codex/package.json`;
export const ENSURE_CODEX = `pinned() { [ -x ${RUNNER_DIR}/node_modules/.bin/codex ] && [ "$(node -p 'require(process.argv[1]).version' ${CODEX_PACKAGE} 2>/dev/null)" = ${CODEX_VERSION} ]; }; pinned && exit 0; exec 9>/tmp/sky-codex-install.lock && flock -w 600 9 || exit 1; pinned && exit 0; [ -w ${RUNNER_DIR} ] || sudo install -d -o "$(id -u)" -g "$(id -g)" ${RUNNER_DIR}; npm install --prefix ${RUNNER_DIR} --no-audit --no-fund ${RUNNER_CODEX} >&2 && pinned && exit 3; echo "Codex ${CODEX_VERSION} is still not under ${RUNNER_DIR} after npm install" >&2; exit 1`;

/**
 * Makes the sprite hold the pinned Codex under the runner dir, as provisioning installs it, for a
 * sprite provisioned before Codex was: `installed` when it had to, `present` when it was there.
 * Throws with npm's output tail when the install fails.
 */
export async function ensureCodex(
  sprites: SpriteOps,
  spriteName: string,
): Promise<"present" | "installed"> {
  const out = await execInSprite(
    sprites,
    spriteName,
    ["sh", "-c", ENSURE_CODEX],
    {
      op: "ensure-codex",
      timeoutMs: sprites.longTimeoutMs,
    },
  );
  if (out.exitCode === 0) return "present";
  if (out.exitCode === 3) return "installed";
  throw new CodexInstallError(
    `installing Codex ${CODEX_VERSION} failed (exit ${out.exitCode}): ${out.stderr.trim().slice(-TAIL_CHARS)}`,
  );
}

/** The Codex install ran on the sprite and failed; any other failure of `ensureCodex` is the exec's own. */
export class CodexInstallError extends Error {}
// = FX_VERSION in packages/runner/src/fx.ts: the fx release an fx run drives
export const FX_VERSION = "0.0.20";
export const FX_BIN = `${RUNNER_DIR}/bin/fx`;
const FX_ASSET = "fx-linux-x86_64.tar.gz";
const FX_URL = `https://github.com/vercel-labs/fx/releases/download/v${FX_VERSION}/${FX_ASSET}`;
// exits 0 when FX_BIN already prints the pinned version, 3 when it had to download it, 1 otherwise.
// fx is one static binary: the pinned release tarball is checked against its published .sha256 before
// anything is installed, in a directory of its own, then moved into place so a run never sees half a file.
// Under a lock like Codex's, and touching nothing but FX_BIN
export const ENSURE_FX = `pinned() { [ -x ${FX_BIN} ] && [ "$(${FX_BIN} --version 2>/dev/null | tr -d '\\r' | awk '{print $NF}')" = ${FX_VERSION} ]; }; pinned && exit 0; exec 9>/tmp/sky-fx-install.lock && flock -w 600 9 || exit 1; pinned && exit 0; [ -w ${RUNNER_DIR} ] || sudo install -d -o "$(id -u)" -g "$(id -g)" ${RUNNER_DIR}; mkdir -p ${RUNNER_DIR}/bin && tmp="$(mktemp -d)" && trap 'rm -rf "$tmp"' EXIT && cd "$tmp" && curl -fsSL --retry 3 -o ${FX_ASSET} ${FX_URL} >&2 && curl -fsSL --retry 3 -o ${FX_ASSET}.sha256 ${FX_URL}.sha256 >&2 || { echo "downloading fx ${FX_VERSION} failed" >&2; exit 1; }; want="$(awk '{print $1; exit}' ${FX_ASSET}.sha256)"; have="$(sha256sum ${FX_ASSET} | awk '{print $1}')"; [ -n "$want" ] && [ "$want" = "$have" ] || { echo "fx ${FX_VERSION} checksum mismatch: published $want, downloaded $have" >&2; exit 1; }; mkdir x && tar -xzf ${FX_ASSET} -C x && bin="$(find x -type f -name fx | head -n 1)" && [ -n "$bin" ] && install -m 755 "$bin" ${FX_BIN}.new && mv -f ${FX_BIN}.new ${FX_BIN} && pinned && exit 3; echo "fx ${FX_VERSION} is still not at ${FX_BIN} after the install" >&2; exit 1`;

/**
 * Makes the sprite hold the pinned fx binary at `FX_BIN`, which every run finds there without
 * installing it: `installed` when it had to download it, `present` when it was there. Throws with the
 * install's output tail when it fails.
 */
export async function ensureFx(
  sprites: SpriteOps,
  spriteName: string,
): Promise<"present" | "installed"> {
  const out = await execInSprite(sprites, spriteName, ["sh", "-c", ENSURE_FX], {
    op: "ensure-fx",
    timeoutMs: sprites.longTimeoutMs,
  });
  if (out.exitCode === 0) return "present";
  if (out.exitCode === 3) return "installed";
  throw new FxInstallError(
    `installing fx ${FX_VERSION} failed (exit ${out.exitCode}): ${out.stderr.trim().slice(-TAIL_CHARS)}`,
  );
}

/** The fx install ran on the sprite and failed; any other failure of `ensureFx` is the exec's own. */
export class FxInstallError extends Error {}
export const AGY_BIN = `${RUNNER_DIR}/bin/agy`;
// exits 0 when AGY_BIN already runs, 3 when the installer had to put it there, 1 otherwise. Google's
// installer takes the target directory and does nothing when the target file exists, so a binary that is
// there but doesn't run is removed first. Under a lock like fx's; the installer also keeps its own staging
// files and shell setup in the user's home, and agy isn't pinned: it updates itself
export const ENSURE_AGY = `present() { [ -x ${AGY_BIN} ] && ${AGY_BIN} --version >/dev/null 2>&1; }; present && exit 0; exec 9>/tmp/sky-agy-install.lock && flock -w 600 9 || exit 1; present && exit 0; [ -w ${RUNNER_DIR} ] || sudo install -d -o "$(id -u)" -g "$(id -g)" ${RUNNER_DIR}; mkdir -p ${RUNNER_DIR}/bin && rm -f ${AGY_BIN} && curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir ${RUNNER_DIR}/bin >&2 && present && exit 3; echo "agy is still not at ${AGY_BIN} after the install" >&2; exit 1`;

/**
 * Makes the sprite hold the Antigravity CLI at `AGY_BIN`, which every `agy` run finds there without
 * installing it: `installed` when it had to, `present` when it was there. Throws with the install's
 * output tail when it fails.
 */
export async function ensureAgy(
  sprites: SpriteOps,
  spriteName: string,
): Promise<"present" | "installed"> {
  const out = await execInSprite(
    sprites,
    spriteName,
    ["sh", "-c", ENSURE_AGY],
    {
      op: "ensure-agy",
      timeoutMs: sprites.longTimeoutMs,
    },
  );
  if (out.exitCode === 0) return "present";
  if (out.exitCode === 3) return "installed";
  throw new AgyInstallError(
    `installing agy failed (exit ${out.exitCode}): ${out.stderr.trim().slice(-TAIL_CHARS)}`,
  );
}

/** The agy install ran on the sprite and failed; any other failure of `ensureAgy` is the exec's own. */
export class AgyInstallError extends Error {}
// finds the SDK's bundled `claude` under the runner dir, which is the script's first argument
const FIND_CLAUDE = `
const sdk = process.argv[1] + "/node_modules/@anthropic-ai";
const platform = readdirSync(sdk).find(
  (d) => d.startsWith("claude-agent-sdk-") && existsSync(sdk + "/" + d + "/claude"),
);
if (!platform) throw new Error("no claude binary under " + sdk);
const bin = sdk + "/" + platform + "/claude";
`;
// under $HOME, which outlives reprovisioning as the user config it records does
const APPLIED_BASE_FILE = ".sky/base-applied.json";
// the base profile holds no secret value, but its JSON is longer than an exec's URL query allows
const BASE_PROFILE_FILE = "/tmp/sky-base.json";
// a sprite with no `APPLIED_BASE_FILE` may hold the profile an earlier API version applied here and
// left; its plugins and MCP servers are what that version added
const LEFTOVER_BASE_FILE = "/tmp/sky-base-profile.json";
/**
 * Makes the sprite user's profile-added config match a base profile, which may declare nothing.
 * `$HOME/.claude` outlives reprovisioning, so what earlier applies added is recorded in
 * `APPLIED_BASE_FILE` (a marketplace by the name its `add` reported), and whatever of it the profile
 * no longer declares is removed first; config no profile declared is never touched. Then it adds the
 * marketplaces, installs and updates the plugins at user scope, and registers the MCP servers at user
 * scope. The record is written before the adds, so a failed apply still names what it may have added.
 * It runs as `node -e` with the runner dir, the profile's JSON file and `LEFTOVER_BASE_FILE` as
 * arguments. A secret an MCP server needs is written as a `${NAME}` reference the session expands
 * from its own env, so the profile's config holds no value. Marketplaces and plugins refresh on every
 * run; an MCP server is removed first so a rerun replaces it.
 */
const APPLY_BASE = `
const { execFileSync } = require("node:child_process");
const { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { dirname } = require("node:path");
const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
const profile = JSON.parse(readFileSync(process.argv[2], "utf8"));
const recordFile = homedir() + "/${APPLIED_BASE_FILE}";
const leftover = readJson(process.argv[3]);
const applied = readJson(recordFile) ?? {
  marketplaces: {},
  plugins: leftover?.plugins ?? [],
  mcpServers: Object.keys(leftover?.mcpServers ?? {}),
};
const dropped = {
  marketplaces: Object.entries(applied.marketplaces)
    .filter(([source]) => !profile.marketplaces.includes(source))
    .map(([, name]) => name),
  plugins: applied.plugins.filter((plugin) => !profile.plugins.includes(plugin)),
  mcpServers: applied.mcpServers.filter((name) => !(name in profile.mcpServers)),
};
const record = {
  marketplaces: Object.fromEntries(
    Object.entries(applied.marketplaces).filter(([source]) => profile.marketplaces.includes(source)),
  ),
  plugins: profile.plugins,
  mcpServers: Object.keys(profile.mcpServers),
};
const declaresNothing = profile.marketplaces.length === 0 && record.plugins.length === 0 && record.mcpServers.length === 0;
const save = () => {
  if (declaresNothing) return rmSync(recordFile, { force: true });
  mkdirSync(dirname(recordFile), { recursive: true });
  writeFileSync(recordFile, JSON.stringify(record));
};
if (declaresNothing && Object.values(dropped).every((items) => items.length === 0)) {
  save();
  process.exit(0);
}
${FIND_CLAUDE}
const claude = (...args) => {
  try {
    execFileSync(bin, args, { stdio: "inherit" });
  } catch (err) {
    process.exit(err.status || 1);
  }
};
const claudeOut = (...args) => {
  try {
    const out = execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    process.stdout.write(out);
    return out;
  } catch (err) {
    process.exit(err.status || 1);
  }
};
// claude has no JSON list of MCP servers, and \`mcp get\` health-checks the server, so absence is read
// from the message this pinned version prints
const removeMcp = (name) => {
  try {
    execFileSync(bin, ["mcp", "remove", name, "--scope", "user"], { encoding: "utf8", stdio: ["ignore", "inherit", "pipe"] });
  } catch (err) {
    if (String(err.stderr).includes("No MCP server named")) return;
    process.stderr.write(err.stderr ?? "");
    process.exit(err.status || 1);
  }
};
// plugins before their marketplaces: removing a marketplace leaves its plugins installed
if (dropped.plugins.length > 0) {
  const installed = JSON.parse(claudeOut("plugin", "list", "--json"))
    .filter((plugin) => plugin.scope === "user")
    .map((plugin) => plugin.id);
  for (const plugin of dropped.plugins) {
    if (installed.includes(plugin)) claude("plugin", "uninstall", plugin, "--scope", "user");
  }
}
if (dropped.marketplaces.length > 0) {
  const known = JSON.parse(claudeOut("plugin", "marketplace", "list", "--json")).map((m) => m.name);
  for (const name of dropped.marketplaces) {
    if (known.includes(name)) claude("plugin", "marketplace", "remove", name, "--scope", "user");
  }
}
for (const name of dropped.mcpServers) removeMcp(name);
save();
for (const source of profile.marketplaces) {
  const added = claudeOut("plugin", "marketplace", "add", source, "--json").trim().split("\\n").at(-1);
  record.marketplaces[source] = JSON.parse(added).marketplace;
  save();
}
if (profile.plugins.length > 0) {
  claude("plugin", "marketplace", "update");
  for (const plugin of profile.plugins) claude("plugin", "install", plugin, "--scope", "user");
  for (const plugin of profile.plugins) claude("plugin", "update", plugin, "--scope", "user");
}
const refs = (names) => Object.fromEntries(Object.entries(names).map(([key, secret]) => [key, "\${" + secret + "}"]));
for (const [name, server] of Object.entries(profile.mcpServers)) {
  removeMcp(name);
  const config = "command" in server
    ? { type: "stdio", command: server.command, args: server.args, env: refs(server.env) }
    : { type: "http", url: server.url, headers: refs(server.headers) };
  claude("mcp", "add-json", name, JSON.stringify(config), "--scope", "user");
}
`;
/**
 * Installs, for the sprite's user, the plugins the clone's `.claude/settings.json` enables, after
 * adding the `extraKnownMarketplaces` entries they come from. A headless session honors
 * `enabledPlugins` only for a plugin already installed; it never fetches one. Runs as `node -e` in
 * the clone with the runner dir as its argument, so it uses the `claude` the SDK bundles. It runs
 * after the env's setup, which may add a marketplace the settings don't declare, so a plugin whose
 * marketplace is known by neither fails naming it before any install.
 * `$HOME/.claude` outlives reprovisioning and a repeat add or install fetches nothing, so every
 * run refreshes the marketplaces and updates each plugin.
 */
const INSTALL_PLUGINS = `
const { execFileSync } = require("node:child_process");
const { existsSync, readdirSync, readFileSync } = require("node:fs");
const file = ".claude/settings.json";
const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const enabled = settings.enabledPlugins ?? {};
const plugins = Object.keys(enabled).filter((p) => enabled[p] === true);
if (plugins.length === 0) process.exit(0);
const sdk = process.argv[1] + "/node_modules/@anthropic-ai";
const platform = readdirSync(sdk).find(
  (d) => d.startsWith("claude-agent-sdk-") && existsSync(sdk + "/" + d + "/claude"),
);
if (!platform) throw new Error("no claude binary under " + sdk);
const claude = (...args) => {
  try {
    execFileSync(sdk + "/" + platform + "/claude", args, { stdio: "inherit" });
  } catch (err) {
    process.exit(err.status || 1);
  }
};
const fail = (name, why) => {
  console.error('marketplace "' + name + '" in ' + file + ": " + why);
  process.exit(1);
};
// the url forms marketplace add clones; any other http(s) url it fetches as a marketplace.json
const addClones = (url) =>
  /^[^/@:]+@[^/:]+:/.test(url) ||
  (/^https?:/.test(url) && URL.canParse(url) &&
    (url.endsWith(".git") || url.includes("/_git/") || ["github.com", "gitlab.com"].includes(new URL(url).hostname)));
// marketplace add takes one source string, so a field that string can't carry is refused, not dropped
const addArgs = (name, source) => {
  if (typeof source?.source !== "string") fail(name, "no source object");
  const { source: type, repo, url, path, ref, sparsePaths } = source;
  const pinned = (where) => (ref ? where + "#" + ref : where);
  const sparse = sparsePaths?.length ? ["--sparse", ...sparsePaths] : [];
  if ((type === "github" || type === "git") && path) fail(name, "marketplace add can't read a " + type + " source's path");
  if (type === "github") return [pinned(repo), ...sparse];
  if (type === "git") {
    if (typeof url !== "string" || !addClones(url)) fail(name, url + " isn't a url marketplace add clones; end it in .git");
    return [pinned(url), ...sparse];
  }
  if (type === "url") {
    if (source.headers || source.headersHelper) fail(name, "marketplace add can't send a url source's headers");
    return [url];
  }
  if (type === "directory" || type === "file") return [path];
  fail(name, "unsupported source: " + type);
};
const marketplaceOf = (plugin) => plugin.slice(plugin.lastIndexOf("@") + 1);
const used = new Set(plugins.map(marketplaceOf));
const adds = Object.entries(settings.extraKnownMarketplaces ?? {})
  .filter(([name]) => used.has(name))
  .map(([name, entry]) => addArgs(name, entry?.source));
for (const args of adds) claude("plugin", "marketplace", "add", ...args);
let listed;
try {
  listed = execFileSync(sdk + "/" + platform + "/claude", ["plugin", "marketplace", "list", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
} catch (err) {
  process.exit(err.status || 1);
}
const known = new Set(JSON.parse(listed).map((m) => m.name));
const missing = plugins.filter((p) => !known.has(marketplaceOf(p)));
for (const plugin of missing) {
  console.error(
    'plugin "' + plugin + '" in ' + file + ': marketplace "' + marketplaceOf(plugin) + '" is not known; declare it in ' +
      'extraKnownMarketplaces, or add it in the setup with "$SKY_CLAUDE" plugin marketplace add <source>',
  );
}
if (missing.length > 0) process.exit(1);
claude("plugin", "marketplace", "update");
for (const plugin of plugins) claude("plugin", "install", plugin, "--scope", "user");
for (const plugin of plugins) claude("plugin", "update", plugin, "--scope", "user");
`;
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** `export NAME='value'` lines for sh to source; later names override earlier ones. */
export const envFile = (vars: Iterable<readonly [string, string]>) =>
  [...vars]
    .map(([name, value]) => `export ${name}=${shellQuote(value)}\n`)
    .join("");

// the store steps' env, as a run's, rides in a file: an exec's argv and env reach the sprite as URL
// query params
const STORE_ENV_FILE = "/tmp/sky-store.env";
// the repo pull's env, only the env secrets `cloneRepo` reads, rides in a file for the same reason
const REPO_ENV_FILE = "/tmp/sky-repo.env";
const PULL_REPO = `. "$1" && exec node ${RUNNER} repo-pull "$2" "$3"`;
const PULL_STORE = `. "$1" && exec node ${RUNNER} store-sync pull`;
// the store's own setup script, when it has one, in the checkout the profile's layout names. Only
// the root resolution sees the env file, sourced in a subshell, and the file is removed before the
// script starts: the script is repo code, and gets neither the env's secrets nor the GitHub
// connector, in its environment or on disk
export const RUN_STORE_SETUP = `home=$(. "$1" || exit 1; printf %s "$HOME/\${SKY_STORE_HOME:-.sky-store}") || exit 1; rm -f "$1" || exit 1; if [ -f "$home/setup.sh" ]; then bash "$home/setup.sh"; fi`;
// a v1 sprite's node ships corepack but no pnpm or yarn; corepack's shims go under $HOME, so need no
// root, and resolve the repo's `packageManager` version when run
const PACKAGE_MANAGERS_DIR = "$HOME/.local/bin";
// a Sprites 2 sprite's node (v26) ships no corepack, so a sprite without one gets it from npm, into
// node's global prefix, which that sprite's user owns and has on PATH
const ENSURE_COREPACK = `{ command -v corepack >/dev/null || npm install -g --no-audit --no-fund corepack; }`;
/**
 * Puts the shims first on PATH for a non-login shell, which reads no profile. Turns corepack's
 * download prompt off, since with a TTY it can stop to ask before fetching a package manager.
 */
export const WITH_PACKAGE_MANAGERS = `export PATH="${PACKAGE_MANAGERS_DIR}:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0`;
/**
 * Points `SKY_CLAUDE` at the SDK's bundled `claude`, so a setup can add a marketplace the plugin step
 * then installs from; the first one that runs, since a glob can also match the other libc's build.
 * Then gets corepack if node lacks it, enables the shims and execs its argv (the setup); enabling
 * again on a rerun is harmless.
 */
const PREPARE_SETUP = `for c in ${RUNNER_DIR}/node_modules/@anthropic-ai/claude-agent-sdk-*/claude; do "$c" --version >/dev/null 2>&1 && export SKY_CLAUDE="$c" && break; done; mkdir -p "${PACKAGE_MANAGERS_DIR}" && ${ENSURE_COREPACK} && corepack enable --install-directory "${PACKAGE_MANAGERS_DIR}" && ${WITH_PACKAGE_MANAGERS} && exec "$@"`;
// env values the runner reads as switches, not secrets: redacting a "0" or "1" shreds every digit
const SWITCHES = new Set(["SKY_ANON_GIT"]);
const secretValues = (vars: ReadonlyMap<string, string>) =>
  [...vars].filter(([name]) => !SWITCHES.has(name)).map(([, value]) => value);
// ≤ the length CHECK on environments.failure_stderr in db/src/schema.ts
const TAIL_CHARS = 4000;

const INTERRUPTED =
  "interrupted: the API restarted during this step; a retry provisions from the start";

// repo and store pulls through the connector at once; one more than one lets two environments overlap
// their download and checkout, and four rebuilds still share what a single hour allows
const CONNECTOR_CONCURRENCY = 2;

class StepFailed extends Error {}

type Deps = {
  db: Db;
  secretEncryptionKey: Buffer;
  secrets: KnownSecrets;
  sprites: SpriteOps;
  ensureBundle: BundleInstaller;
  /** The API's configured base profiles, by name. */
  baseProfiles: Record<string, BaseProfile>;
  /** The memory limit and reserve the sprite's cgroups are capped by, as at a launch. */
  memory: Pick<Config, "spriteMemoryLimitMb" | "spriteMemoryReserveMb">;
  log: (line: string) => void;
  /** How many provisions may run connector-heavy steps (the repo and store pulls) at once. */
  connectorConcurrency?: number;
};
type Target = {
  id: EnvironmentId;
  repo: string;
  setup: string;
  base: string | null;
  sprites: SpritesVersion;
  /** A v2 sprite's size; null on v1. */
  memoryGb: number | null;
  cpus: number | null;
  memoryMb: number | null;
};

/**
 * Runs provisioning as in-process background jobs. A failure lands in `failure_step` and
 * `failure_stderr`: the failed command's output tail (stdout and stderr together), or the Sprites
 * error for create/checkpoint, a timeout's included. Clone, installs, setup, checkpoint and a Sprites 2
 * create are bounded by `sprites.longTimeoutMs`, every other call by `sprites.timeoutMs`.
 */
export function createProvisioner({
  db,
  secretEncryptionKey,
  secrets,
  sprites,
  ensureBundle,
  baseProfiles,
  memory,
  log,
  connectorConcurrency = CONNECTOR_CONCURRENCY,
}: Deps) {
  // the connector's GitHub quota is one hourly budget shared by every environment provisioning
  const withConnectorSlot = createSemaphore(connectorConcurrency);
  async function run(env: Target): Promise<void> {
    const name = spriteNameIn(env.sprites, env.id);
    const profile = env.base === null ? undefined : baseProfiles[env.base];
    // env secret values a step handed to the sprite, which its output may echo into the stored failure
    const stepSecrets: string[] = [];
    const exec = async (argv: [string, ...string[]], op: string) => {
      const out = await execInSprite(sprites, name, argv, { op });
      if (out.exitCode !== 0) {
        throw new StepFailed(out.stderr || `exited with code ${out.exitCode}`);
      }
    };
    // clone, install and setup print plenty, so their output stays in a log in the sprite
    const execNoisy = async (
      argv: [string, ...string[]],
      op: string,
      log: string,
      { cwd, known }: { cwd?: string; known?: readonly string[] } = {},
    ) => {
      const out = await execLogged(sprites, name, argv, {
        op,
        timeoutMs: sprites.longTimeoutMs,
        known,
        cwd,
        log,
        // the failure handler redacts this, then keeps its last TAIL_CHARS
        tailBytes: TAIL_CHARS + REDACTION_MARGIN,
      });
      if (out.exitCode !== 0) {
        throw new StepFailed(out.tail || `exited with code ${out.exitCode}`);
      }
    };
    // the checkpoint must not keep the env's secrets, so a file that stays fails the step
    const removeEnvFiles = async (paths: string[], op: string) => {
      const failed = (detail: string) =>
        new StepFailed(`could not remove ${paths.join(" ")}: ${detail}`);
      const out = await execInSprite(sprites, name, ["rm", "-f", ...paths], {
        op,
        known: stepSecrets,
      }).catch((err: unknown) => {
        throw failed(err instanceof Error ? err.message : String(err));
      });
      if (out.exitCode !== 0) {
        throw failed(out.stderr || `exited with code ${out.exitCode}`);
      }
    };
    /**
     * The sprite reaches GitHub only through its connector, which carries REST and no git
     * transport, so the profile's store (possibly private) is checked out by the runner's
     * `store-sync pull`, then the store's own `setup.sh` runs. The checkout outlives reprovisioning
     * and a pull merges what is there, so this is safe to repeat. Without a connector secret there
     * is nothing to reach GitHub with. A failure, a timeout included, is logged and never fails
     * provisioning: each run's own pull tries again.
     */
    const checkoutStore = async (
      envId: EnvironmentId,
      sprite: string,
      profile: BaseProfile | undefined,
    ): Promise<void> => {
      let known: string[] = [];
      try {
        if (!profile?.storeRepo) return;
        if (!hasConnectorSecret(db, envId, "GITHUB_CONNECTOR")) return;
        const stored = openEnvSecrets(db, secretEncryptionKey, envId);
        // the runner's own off switches, `KRU_NO_STORE_SYNC` being the earlier name, read from the same env on every run
        if (
          stored.get("SKY_NO_STORE_SYNC") ||
          stored.get("KRU_NO_STORE_SYNC")
        ) {
          return;
        }
        const redactable = redactableSecrets(
          db,
          secrets,
          envId,
          stored,
          baseProfiles,
        );
        known = secretValues(redactable);
        await ensureBundle(sprite, `provision-${envId}`);
        await writeSpriteFile(
          sprites,
          sprite,
          STORE_ENV_FILE,
          envFile([...stored, ...storeEnv(profile)]),
          { op: "write-store-env", mode: 0o600, known },
        );
        try {
          await withConnectorSlot(() =>
            execNoisy(
              ["sh", "-c", PULL_STORE, "sh", STORE_ENV_FILE],
              "store-pull",
              "/tmp/sky-store.log",
              { known },
            ),
          );
          await execNoisy(
            ["bash", "-c", RUN_STORE_SETUP, "bash", STORE_ENV_FILE],
            "store-setup",
            "/tmp/sky-store-setup.log",
            { known },
          );
        } finally {
          // the checkpoint must not keep the env's secrets
          await execInSprite(sprites, sprite, ["rm", "-f", STORE_ENV_FILE], {
            op: "rm-store-env",
            known,
          });
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        log(
          `checking out the store in ${sprite} failed: ${redact(detail, [...secrets.values(), ...known])}`,
        );
      }
    };
    /**
     * Puts the env's repo at `REPO_DIR`. With a connector secret the runner's `repo-pull` fetches it
     * through the gateway, so a private repo works; the checkout holds GitHub's own commit, which
     * the agents' worktrees branch from and their publishes build on. Without one, a plain clone
     * of a public repo.
     */
    const cloneRepo = async (): Promise<void> => {
      if (!hasConnectorSecret(db, env.id, "GITHUB_CONNECTOR")) {
        await execNoisy(
          ["git", "clone", cloneUrl(env.repo), REPO_DIR],
          "clone",
          "/tmp/sky-clone.log",
        );
        return;
      }
      // only these are read, so an unrelated secret that won't decrypt can't fail the clone
      const pulled = openEnvSecrets(db, secretEncryptionKey, env.id, [
        "GITHUB_CONNECTOR",
        "GITHUB_GATEWAY_URL",
        "SKY_ANON_GIT",
      ]);
      const known = secretValues(pulled);
      stepSecrets.push(...known);
      const removeEnvFile = () =>
        removeEnvFiles([REPO_ENV_FILE], "rm-repo-env");
      await ensureBundle(name, `provision-${env.id}`);
      try {
        // in the try: a write that errors client-side may still have landed
        await writeSpriteFile(sprites, name, REPO_ENV_FILE, envFile(pulled), {
          op: "write-repo-env",
          mode: 0o600,
          known,
        });
        await withConnectorSlot(() =>
          execNoisy(
            ["sh", "-c", PULL_REPO, "sh", REPO_ENV_FILE, env.repo, REPO_DIR],
            "clone",
            "/tmp/sky-clone.log",
            { known },
          ),
        );
      } catch (err) {
        // the pull's failure is the one recorded; a file left behind is only logged
        await removeEnvFile().catch((rmErr: unknown) => {
          const detail = rmErr instanceof Error ? rmErr.message : String(rmErr);
          log(
            `sprite ${name} kept ${REPO_ENV_FILE} after a failed clone: ${redact(detail, [...secrets.values(), ...known])}`,
          );
        });
        throw err;
      }
      await removeEnvFile();
    };
    /**
     * Makes the sprite's user config hold the profile's plugins and MCP servers and none an earlier
     * profile added, so it runs with no profile too; its values are secret names, never secrets.
     */
    const applyBase = async (profile: BaseProfile | undefined) => {
      const {
        marketplaces = [],
        plugins = [],
        mcpServers = {},
      } = profile ?? {};
      await writeSpriteFile(
        sprites,
        name,
        BASE_PROFILE_FILE,
        JSON.stringify({ marketplaces, plugins, mcpServers }),
        { op: "write-base-profile", known: [] },
      );
      await execNoisy(
        [
          "node",
          "-e",
          APPLY_BASE,
          RUNNER_DIR,
          BASE_PROFILE_FILE,
          LEFTOVER_BASE_FILE,
        ],
        "apply-base",
        "/tmp/sky-base.log",
        { cwd: REPO_DIR },
      );
      await exec(
        ["rm", "-f", BASE_PROFILE_FILE, LEFTOVER_BASE_FILE],
        "rm-base-profile",
      );
    };
    let step: (typeof environmentFailureSteps)[number] = "create";
    // the step in progress is stored as it starts, so a restart can name where it stopped
    const begin = (next: typeof step) => {
      step = next;
      db.update(environments)
        .set({ failureStep: next })
        .where(eq(environments.id, env.id))
        .run();
    };
    try {
      if (env.base !== null && !profile) {
        throw new StepFailed(
          `base profile ${JSON.stringify(env.base)} is not configured on this server`,
        );
      }
      begin("create");
      await ensureSprite(
        sprites,
        name,
        baseSpriteLabels(env.id, env.repo),
        env.sprites === "v2"
          ? {
              memoryGb: env.memoryGb ?? V2_DEFAULT_MEMORY_GB,
              cpus: env.cpus ?? V2_DEFAULT_CPUS,
            }
          : undefined,
      );
      // before anything that fills the page cache (the installs, the clone, the setup script): the kernel
      // leaves memory charged to the group that first used it, and cache charged outside `capped` isn't
      // reclaimed when `capped` fills. Never a gate: a sprite that can't take the cap is provisioned uncapped
      // (with the cap off there is nothing to set up, and a launch lifts an old one)
      // a v2 sprite's own limit is the size it was created with, so the server-wide cap, sized for Sprites 1, doesn't apply
      if (memory.spriteMemoryLimitMb > 0 && env.sprites === "v1") {
        const { warning } = await ensureMemoryCap(
          sprites,
          name,
          memory,
          env.memoryMb,
        );
        if (warning) log(`provisioning ${env.id}: ${warning}`);
      }
      // before the clone: the runner imports the SDK at load, and the connector's repo-pull runs it
      begin("setup");
      await execNoisy(
        ["sh", "-c", installRunnerSdk],
        "install-sdk",
        "/tmp/sky-sdk.log",
      );
      begin("clone");
      // a v1 sprite's user can already write /workspace
      if (env.sprites === "v2") {
        await exec(["sh", "-c", ENSURE_WORKSPACE], "mk-workspace");
      }
      // <epoch ms, zero-padded so names sort by age>-<8 hex>: unique per run, so a second retry never
      // collides with the first's entry
      const entry = `${Date.now().toString().padStart(15, "0")}-${randomUUID().slice(0, 8)}`;
      await exec(
        [
          "sh",
          "-c",
          MOVE_ASIDE,
          "sh",
          TRASH_DIR,
          entry,
          REPO_DIR,
          WORKTREES_DIR,
        ],
        "mv-repo",
      );
      log(
        `sprite ${name}: moved the previous ${REPO_DIR} and ${WORKTREES_DIR}, where present, to ${TRASH_DIR}/${entry}; older trash is deleted in the background`,
      );
      // Detached, and not awaited: a slow volume's delete is exactly what the move above keeps off
      // the provisioning path, so older trash entries go in a background shell nothing here waits
      // for. A failure or a cut leaves them for the next run's cleanup and never fails the step; the
      // script only ever removes children of TRASH_DIR.
      void execInSprite(
        sprites,
        name,
        [
          "sh",
          "-c",
          `nohup sh -c '${PRUNE_TRASH}' sh ${TRASH_DIR} ${TRASH_KEEP} >>${TRASH_LOG} 2>&1 </dev/null &`,
        ],
        { op: "prune-trash" },
      ).catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        log(`sprite ${name}: cleaning ${TRASH_DIR} failed: ${detail}`);
      });
      await cloneRepo();
      begin("setup");
      // the profile first, so the env's setup can use what it installs
      await applyBase(profile);
      await execNoisy(
        ["sh", "-c", PREPARE_SETUP, "sh", "bash", "-c", env.setup],
        "setup",
        "/tmp/sky-setup.log",
        { cwd: REPO_DIR },
      );
      await execNoisy(
        ["node", "-e", INSTALL_PLUGINS, RUNNER_DIR],
        "install-plugins",
        "/tmp/sky-plugins.log",
        { cwd: REPO_DIR },
      );
      await checkoutStore(env.id, name, profile);
      begin("checkpoint");
      // a write that landed after its timeout, or a removal that only got logged, can leave either
      await removeEnvFiles([REPO_ENV_FILE, STORE_ENV_FILE], "rm-env-files");
      const checkpointId = await checkpointSprite(sprites, name, "sky setup");
      db.update(environments)
        .set({ ...statusTo("ready"), checkpointId, failureStep: null })
        .where(eq(environments.id, env.id))
        .run();
      liveEvents.environmentChanged(env.id);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      db.update(environments)
        .set({
          ...statusTo("failed"),
          failureStep: step,
          failureStderr: redact(detail, [
            ...secrets.values(),
            ...stepSecrets,
          ]).slice(-TAIL_CHARS),
        })
        .where(eq(environments.id, env.id))
        .run();
      liveEvents.environmentChanged(env.id);
    }
  }

  return {
    /** Starts provisioning without waiting. The caller clears any previous failure. */
    start(env: Target): void {
      run(env).catch((err: unknown) => {
        log(`provisioning ${env.id} could not record its outcome: ${err}`);
      });
    },
  };
}

export type Provisioner = ReturnType<typeof createProvisioner>;

/** The fields of an environment update to `status`; `statusChangedAt` moves only when the row's status really changes. */
export const statusTo = (status: EnvironmentStatus) => ({
  status,
  statusChangedAt: sql<string>`case when ${environments.status} = ${status} then ${environments.statusChangedAt} else ${new Date().toISOString()} end`,
});

/**
 * Provisioning jobs die with the process; call at boot so none stays `provisioning` forever. Each is
 * failed at the step it was in, `create` when it never started one.
 */
export function failInterruptedProvisioning(db: Db): void {
  const failed = db
    .update(environments)
    .set({
      ...statusTo("failed"),
      failureStep: sql`coalesce(${environments.failureStep}, 'create')`,
      failureStderr: INTERRUPTED,
    })
    .where(eq(environments.status, "provisioning"))
    .returning({ id: environments.id })
    .all();
  for (const { id } of failed) liveEvents.environmentChanged(id);
}
