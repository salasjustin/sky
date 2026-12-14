import { readFileSync } from "node:fs";
import {
  DELIVERY_LIST_MAX_LIMIT,
  EventType,
  OpenBotWebhookSecret,
  STALE_ERROR_PREFIX,
  StandardWebhookSecret,
} from "@sky/shared";
import type { AgentCommand } from "./agent.js";
import type { ApiDelivery, ApiWebhook } from "./api.js";
import type { Io } from "./cli.js";
import { readStdinValue, stripFinalNewline } from "./input.js";
import { UsageError } from "./output.js";
import { resolveEnvId } from "./secret.js";

/** What the last attempt got: the HTTP status, else why there was no response. */
const outcome = (status: number | null, error: string | null | undefined) =>
  status !== null ? String(status) : (error ?? "no response");

const webhookLine = (w: ApiWebhook) => {
  const base = `${w.id} ${w.format} ${w.url} ${w.eventTypes.join(",")}${
    w.environmentIds ? ` ${w.environmentIds.join(",")}` : ""
  }`;
  const results: string[] = [];
  if (w.failing) results.push("FAILING");
  if (w.lastAttempt) {
    const { at, status, error, attempt } = w.lastAttempt;
    results.push(
      `last ${outcome(status, error)} at ${at} (attempt ${attempt})`,
    );
  }
  if (w.failedStreak) results.push(`${w.failedStreak} failed in a row`);
  return results.length === 0 ? base : `${base} | ${results.join(", ")}`;
};

const deliveryLine = (d: ApiDelivery) => {
  const head = `${d.createdAt} ${d.status} ${d.eventType} ${d.runId} attempts ${d.attempts}`;
  // a delivery dropped unsent says why in its own words, after the status its last attempt got
  if (d.lastError?.startsWith(STALE_ERROR_PREFIX)) {
    const last = d.lastStatus === null ? "" : ` last ${d.lastStatus},`;
    return `${head}${last} ${d.lastError}`;
  }
  const last =
    d.lastStatus === null && d.lastError === null
      ? ""
      : ` last ${outcome(d.lastStatus, d.lastErrorKind)}`;
  const error =
    d.lastError !== null && d.lastStatus === null ? ` (${d.lastError})` : "";
  return `${head}${last}${error}`;
};

const split = (list: string) =>
  list
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** The secret never comes from argv, where `ps` and shell history would keep it: `-` reads stdin (a hidden prompt on a terminal), `@path` a file. */
async function readSecret(
  source: string,
  url: string,
  io: Io,
  format: "standard" | "openbot",
): Promise<string> {
  let raw: string;
  let from: string;
  if (source === "-") {
    from = "from stdin";
    raw = await readStdinValue(io, {
      prompt: `Secret for ${url}: `,
      noun: "secret",
      empty: `the secret ${from} is empty`,
    });
  } else if (source.startsWith("@")) {
    const file = source.slice(1);
    from = `in ${file}`;
    try {
      raw = stripFinalNewline(readFileSync(file, "utf8"));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new UsageError(`cannot read ${file}${code ? ` (${code})` : ""}`);
    }
  } else {
    // never echo the argument: it is probably the secret itself
    throw new UsageError(
      "--secret takes @<file> or - (stdin), not the secret itself",
      true,
    );
  }
  if (raw.trim() === "") throw new UsageError(`the secret ${from} is empty`);
  if (format === "openbot") {
    // refused, never trimmed: the secret is raw key bytes, so a trimmed one is another key;
    // the issue messages state the rule without quoting the value
    const parsed = OpenBotWebhookSecret.safeParse(raw);
    if (!parsed.success) {
      throw new UsageError(
        parsed.error.issues.map((issue) => issue.message).join("; "),
      );
    }
    return raw;
  }
  const secret = raw.trim();
  if (!StandardWebhookSecret.safeParse(secret).success) {
    throw new UsageError(
      "the secret must be whsec_ followed by the base64 of a 24-64 byte key",
    );
  }
  return secret;
}

export const webhook: AgentCommand = {
  options: {
    events: { type: "string" },
    format: { type: "string" },
    secret: { type: "string" },
    env: { type: "string" },
    limit: { type: "string" },
    cursor: { type: "string" },
  },
  prepare(positionals, values) {
    const [sub, ...rest] = positionals;
    if (
      sub !== "deliveries" &&
      (values.limit !== undefined || values.cursor !== undefined)
    ) {
      throw new UsageError(
        "--limit and --cursor only go with webhook deliveries",
        true,
      );
    }
    if (sub === "deliveries") {
      const [id, ...extra] = rest;
      if (id === undefined || extra.length > 0) {
        throw new UsageError(
          "webhook deliveries takes <id> [--limit=<n>] [--cursor=<cursor>]",
          true,
        );
      }
      if (values.events || values.format || values.env || values.secret) {
        throw new UsageError(
          "webhook deliveries takes only --limit and --cursor",
          true,
        );
      }
      const query = new URLSearchParams();
      if (values.limit !== undefined) {
        const n = Number(values.limit);
        if (
          !/^\d+$/.test(values.limit) ||
          n < 1 ||
          n > DELIVERY_LIST_MAX_LIMIT
        ) {
          throw new UsageError(
            `--limit takes a whole number from 1 to ${DELIVERY_LIST_MAX_LIMIT}, not '${values.limit}'`,
            true,
          );
        }
        query.set("limit", String(n));
      }
      if (values.cursor !== undefined) {
        if (values.cursor === "")
          throw new UsageError("--cursor is empty", true);
        query.set("cursor", values.cursor);
      }
      return async (api, _io, out) => {
        const page = await api.listWebhookDeliveries(id, query);
        if (out.json || page.data.length > 0) {
          out.result(page.raw, page.data.map(deliveryLine).join("\n"));
        } else {
          out.progress(`no deliveries yet for ${id}`);
        }
        if (page.nextCursor !== undefined) {
          out.progress(
            `older deliveries exist; for the next page pass --cursor=${page.nextCursor}`,
          );
        }
        return 0;
      };
    }
    if (sub !== "add" && (values.events || values.format || values.env)) {
      throw new UsageError(
        "--events, --format and --env only go with webhook add",
        true,
      );
    }
    if (sub !== "add" && values.secret !== undefined) {
      throw new UsageError("--secret only goes with webhook add", true);
    }
    if (sub === "list") {
      if (rest.length > 0) {
        throw new UsageError("webhook list takes no arguments", true);
      }
      return async (api, _io, out) => {
        const { raw, webhooks } = await api.listWebhooks();
        if (webhooks.length === 0 && !out.json) {
          out.progress(
            "no webhooks; add one with sky webhook add <url> --events=<types>",
          );
        } else {
          out.result(raw, webhooks.map(webhookLine).join("\n"));
        }
        return 0;
      };
    }
    if (sub === "delete") {
      const [id, ...extra] = rest;
      if (id === undefined || extra.length > 0) {
        throw new UsageError("webhook delete takes <id>", true);
      }
      return async (api, _io, out) => {
        await api.deleteWebhook(id);
        out.result({ id, deleted: true }, `deleted ${id}`);
        return 0;
      };
    }
    if (sub === "add") {
      const [url, ...extra] = rest;
      if (url === undefined || extra.length > 0) {
        throw new UsageError(
          "webhook add takes <url> --events=<types,...> [--format=standard|openbot --secret=@file|-] [--env=<id|name>,...]",
          true,
        );
      }
      if (values.events === undefined) {
        throw new UsageError("webhook add needs --events=<types,...>", true);
      }
      const eventTypes = split(values.events);
      for (const type of eventTypes) {
        if (!EventType.safeParse(type).success) {
          throw new UsageError(`'${type}' is not an event type`, true);
        }
      }
      if (eventTypes.length === 0) {
        throw new UsageError("--events names no event type", true);
      }
      const format = values.format ?? "sky";
      if (format !== "sky" && format !== "standard" && format !== "openbot") {
        throw new UsageError("--format is sky, standard or openbot", true);
      }
      const secretFormat = format === "sky" ? undefined : format;
      if (secretFormat !== undefined && values.secret === undefined) {
        throw new UsageError(
          `--format=${secretFormat} needs --secret=@file|-`,
          true,
        );
      }
      if (secretFormat === undefined && values.secret !== undefined) {
        throw new UsageError(
          "--secret only goes with --format=standard or openbot",
          true,
        );
      }
      const envRefs = values.env === undefined ? undefined : split(values.env);
      if (envRefs?.length === 0) {
        throw new UsageError("--env names no environment", true);
      }
      return async (api, io, out) => {
        const secret =
          secretFormat === undefined || values.secret === undefined
            ? undefined
            : await readSecret(values.secret, url, io, secretFormat);
        let environmentIds: string[] | undefined;
        if (envRefs) {
          environmentIds = [];
          for (const ref of envRefs) {
            const id = await resolveEnvId(api, ref, out);
            if (id === undefined) return 1;
            environmentIds.push(id);
          }
        }
        const created = await api.createWebhook({
          url,
          eventTypes,
          format,
          ...(secret === undefined ? {} : { secret }),
          ...(environmentIds === undefined ? {} : { environmentIds }),
        });
        out.result(created.raw, webhookLine(created.webhook));
        return 0;
      };
    }
    throw new UsageError(
      sub === undefined
        ? "webhook needs a subcommand: add, list, deliveries or delete"
        : `unknown webhook subcommand '${sub}'`,
      true,
    );
  },
};
