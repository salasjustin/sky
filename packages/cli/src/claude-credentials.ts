import { type ClaudeCredentialSummary, ClaudeWeight } from "@sky/shared";
import type { AgentCommand } from "./agent.js";
import { UsageError } from "./output.js";

const percent = (
  label: string,
  window: { utilization: number } | null | undefined,
) => (window ? `${label}=${Math.round(window.utilization * 100)}%` : "-");

/**
 * Name and kind, when it resets (a dash when not limited; an API key shows out-of-credit once its
 * run failed with "Credit balance is too low", until it is cleared), runs since midnight UTC, the
 * assigned env ids, its last-seen 5-hour and 7-day usage as percentages, then the pool env ids that
 * may use it, then a subscription's weight (a dash for an API key); ids comma-joined, and a dash for an empty list or a window never read. No field can
 * hold a value: the API has none to send.
 */
const credentialLine = (c: ClaudeCredentialSummary) =>
  [
    c.name,
    c.kind,
    c.outOfCredit
      ? "out-of-credit"
      : c.limitedUntil === null
        ? "-"
        : `limited-until=${c.limitedUntil}`,
    c.runsToday,
    c.environments.length === 0
      ? "-"
      : c.environments.map((e) => e.id).join(","),
    percent("5h", c.usage?.fiveHour),
    percent("7d", c.usage?.sevenDay),
    c.poolEnvironments.length === 0
      ? "-"
      : c.poolEnvironments.map((e) => e.id).join(","),
    c.weight === null ? "-" : `weight=${c.weight}`,
  ].join(" ");

export const claudeCredentials: AgentCommand = {
  options: {},
  prepare(positionals) {
    const [sub, ...rest] = positionals;
    if (sub === "clear-credit") {
      const [name, ...extra] = rest;
      if (name === undefined || extra.length > 0) {
        throw new UsageError(
          "claude-credentials clear-credit takes <name>: an API key's name, as sky claude-credentials lists it",
          true,
        );
      }
      return async (api, _io, out) => {
        const cleared = await api.clearCredit(name);
        out.result(
          cleared,
          `${cleared.name}: ${cleared.wasOutOfCredit ? "out-of-credit mark cleared" : "was not marked out of credit"}`,
        );
        return 0;
      };
    }
    if (sub === "set-weight") {
      const [name, raw, ...extra] = rest;
      const weight = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (
        name === undefined ||
        !ClaudeWeight.safeParse(weight).success ||
        extra.length > 0
      ) {
        throw new UsageError(
          "claude-credentials set-weight takes <name> <weight>: a subscription's name and a whole number from 1 to 100",
          true,
        );
      }
      return async (api, _io, out) => {
        const set = await api.setWeight(name, weight);
        out.result(set, `${set.name}: weight ${set.weight}`);
        return 0;
      };
    }
    if (sub === "clear-weight") {
      const [name, ...extra] = rest;
      if (name === undefined || extra.length > 0) {
        throw new UsageError(
          "claude-credentials clear-weight takes <name>: a subscription's name, as sky claude-credentials lists it",
          true,
        );
      }
      return async (api, _io, out) => {
        const cleared = await api.clearWeight(name);
        out.result(
          cleared,
          `${cleared.name}: ${cleared.wasSet ? "weight cleared, back to 1" : "had no weight set, so it counts as 1"}`,
        );
        return 0;
      };
    }
    if (sub !== undefined) {
      throw new UsageError(
        `unknown claude-credentials subcommand '${sub}'; they are clear-credit, set-weight and clear-weight`,
        true,
      );
    }
    return async (api, _io, out) => {
      const credentials = await api.listClaudeCredentials();
      out.result(
        { data: credentials },
        credentials.map(credentialLine).join("\n"),
      );
      return 0;
    };
  },
};
