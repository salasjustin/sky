import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { CONNECTOR_ENV, GATEWAY_URL_ENV } from "./connector.js";
import { DEFAULT_GATEWAY_URL, gateway, parseOrigin } from "./publish.js";
import { git, messageOf } from "./store.js";

export const PR_LOOKUP_USAGE = "pr-lookup [--deadline-ms <ms>] <inputFile>";

const MAX_ITEMS = 50;
const CONCURRENCY = 4;
// the GitHub calls' share of the ~20 s the command may run; node's start and the output take the rest
const MAX_DEADLINE_MS = 18_000;
// below this every call is cut before GitHub could answer, so a shorter budget gets this much
const MIN_DEADLINE_MS = 1_000;

/** `--deadline-ms`, clamped to the budget the command can use; absent, the most it may take. */
function deadlineMsOf(value: string | undefined) {
  if (value === undefined) return MAX_DEADLINE_MS;
  if (!/^\d+$/.test(value)) {
    throw new Error("--deadline-ms is a whole number of milliseconds");
  }
  return Math.min(MAX_DEADLINE_MS, Math.max(MIN_DEADLINE_MS, Number(value)));
}

const Input = z.object({
  items: z
    .array(
      z.object({
        // one line on stderr names it
        key: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[^\n\r]*$/),
        number: z.int().positive().nullable(),
        branch: z.string().min(1).max(255),
      }),
    )
    .max(MAX_ITEMS),
});
type Item = z.infer<typeof Input>["items"][number];

// the fields of GitHub's pull request the lookup reports
const Pull = z.object({
  number: z.int().positive(),
  html_url: z.string(),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().optional(),
  merged_at: z.string().nullable(),
  closed_at: z.string().nullable(),
  created_at: z.string().optional(),
});
type Pull = z.infer<typeof Pull>;

type Result =
  | ReturnType<typeof found>
  | { key: string; status: "none" | "error" };

/** GitHub's answer as `schema`, or an error that fits on the item's one stderr line. */
const readAs = <T>(schema: z.ZodType<T>, path: string, answer: unknown): T => {
  const read = schema.safeParse(answer);
  if (!read.success) {
    throw new Error(
      `GitHub answered ${path} with a pull request it can't read`,
    );
  }
  return read.data;
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const found = (key: string, pull: Pull) => ({
  key,
  status: "found" as const,
  number: pull.number,
  url: pull.html_url,
  title: pull.title,
  state: pull.merged_at
    ? ("merged" as const)
    : pull.state === "open" && pull.draft
      ? ("draft" as const)
      : pull.state,
  mergedAt: pull.merged_at,
  closedAt: pull.closed_at,
  // the API adopts an older closed pull request found on a reused branch only by this
  ...(pull.created_at === undefined ? {} : { createdAt: pull.created_at }),
});

/**
 * Takes out of `text` the connector and the gateway URL's credentials: fetch quotes a URL it
 * refuses, root and connector included, and the gateway's own messages never name the root.
 */
function scrubberOf(connectorId: string, gatewayUrl: string) {
  const secrets = [connectorId, encodeURIComponent(connectorId)];
  try {
    const { password } = new URL(gatewayUrl);
    if (password) secrets.push(password, decodeURIComponent(password));
  } catch {}
  return (text: string) =>
    secrets.reduce(
      (scrubbed, secret) => scrubbed.replaceAll(secret, "[redacted]"),
      text.replace(/(\w+:\/\/)[^\s/@]*@/g, "$1[redacted]@"),
    );
}

/**
 * `runner.mjs pr-lookup [--deadline-ms <ms>] <inputFile>`: the API's, for an environment's branches
 * and pull requests. Looks each item's pull request up through the gateway, by its number or else
 * as the newest one from its head branch, and prints `{"results":[…]}` on one line in the input's
 * order; a failed item is `status: "error"` and a line on stderr. `--deadline-ms` is how long the
 * GitHub calls may take in all, held to 1–18 s (18 s when absent), so the API can hand over what is
 * left of its own budget. Exit status: 0 printed, 1 every item failed (also printed) or the input or
 * clone can't be read, 2 a usage error or no connector.
 */
export async function prLookupMain(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: { stdout: (s: string) => void; stderr: (s: string) => void },
): Promise<number> {
  let file: string | undefined;
  let deadlineMs: number;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { "deadline-ms": { type: "string" } },
    });
    deadlineMs = deadlineMsOf(values["deadline-ms"]);
    if (positionals.length === 1) file = positionals[0];
  } catch (error) {
    io.stderr(`pr-lookup: ${messageOf(error)}\nusage: ${PR_LOOKUP_USAGE}\n`);
    return 2;
  }
  if (!file) {
    io.stderr(`usage: ${PR_LOOKUP_USAGE}\n`);
    return 2;
  }
  const deadline = Date.now() + deadlineMs;
  const left = () => Math.max(0, deadline - Date.now());
  const connectorId = env[CONNECTOR_ENV];
  if (!connectorId) {
    io.stderr(`pr-lookup: ${CONNECTOR_ENV} is not set\n`);
    return 2;
  }
  const gatewayUrl = env[GATEWAY_URL_ENV] || DEFAULT_GATEWAY_URL;
  const scrub = scrubberOf(connectorId, gatewayUrl);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    io.stderr(`pr-lookup: can't read ${file}${code ? ` (${code})` : ""}\n`);
    return 1;
  }
  const input = Input.safeParse(parseJson(text));
  if (!input.success) {
    io.stderr(
      `pr-lookup: the input file isn't {"items":[{"key","number","branch"}]} of at most ${MAX_ITEMS} items\nusage: ${PR_LOOKUP_USAGE}\n`,
    );
    return 2;
  }
  const { items } = input.data;
  let owner: string;
  let repo: string;
  try {
    const g = git(env.REPO_DIR || "/workspace/repo");
    ({ owner, repo } = parseOrigin(await g(["remote", "get-url", "origin"])));
  } catch (error) {
    io.stderr(`pr-lookup: ${messageOf(error)}\n`);
    return 1;
  }
  const call = gateway({
    gatewayUrl,
    connectorId,
    owner,
    repo,
    // every call, its retries and its waits for GitHub's limits end by the deadline
    rateLimit: {
      maxResetWaitS: 0,
      sleep: (ms) =>
        ms > left()
          ? Promise.reject(
              new Error(
                `GitHub asked for a ${Math.ceil(ms / 1000)} s wait, past pr-lookup's ${deadlineMs / 1000} s`,
              ),
            )
          : new Promise((resolve) => setTimeout(resolve, ms)),
    },
    timeout: {
      idleMs: deadlineMs,
      arm: (onIdle, ms) => {
        const timer = setTimeout(onIdle, Math.min(ms, left()));
        return () => clearTimeout(timer);
      },
    },
    progress: (line) => io.stderr(`${scrub(line)}\n`),
  });
  const lookUp = async ({ key, number, branch }: Item): Promise<Result> => {
    if (number !== null) {
      const path = `/pulls/${number}`;
      return found(key, readAs(Pull, path, await call("GET", path)));
    }
    const query = new URLSearchParams({
      state: "all",
      head: `${owner}:${branch}`,
      sort: "created",
      direction: "desc",
      per_page: "1",
    });
    const path = `/pulls?${query}`;
    const [newest] = readAs(z.array(Pull), path, await call("GET", path));
    return newest ? found(key, newest) : { key, status: "none" };
  };
  const results: Result[] = [];
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) {
      const item = items[i] as Item;
      results[i] = await lookUp(item).catch((error: unknown) => {
        io.stderr(`pr-lookup: ${item.key}: ${scrub(messageOf(error))}\n`);
        return { key: item.key, status: "error" };
      });
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  io.stdout(`${JSON.stringify({ results })}\n`);
  // every item failing says GitHub or the gateway is down, not that each pull request is
  return results.length > 0 && results.every((r) => r.status === "error")
    ? 1
    : 0;
}
