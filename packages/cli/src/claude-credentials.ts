import {
  type ClaudeCredentialSummary,
  ClaudeOrderInput,
  ClaudeWeight,
  RenewalDay,
} from "@sky/shared";
import type { AgentCommand } from "./agent.js";
import { ApiError } from "./api.js";
import { UsageError } from "./output.js";

const percent = (
  label: string,
  window: { utilization: number } | null | undefined,
) => (window ? `${label}=${Math.round(window.utilization * 100)}%` : "-");

/** An API key with no weight was never ranked, whatever place the server gives it (last). */
const isRanked = (c: ClaudeCredentialSummary) =>
  c.position !== null && !(c.kind === "api-key" && c.weight === null);

const sortKey = (c: ClaudeCredentialSummary) =>
  isRanked(c) && c.position !== null ? c.position : Number.MAX_SAFE_INTEGER;

/** Ranked credentials by position, then the unranked in the API's order. */
const byPosition = (credentials: ClaudeCredentialSummary[]) =>
  credentials.toSorted((a, b) => sortKey(a) - sortKey(b));

/**
 * Its place in the order (`unranked` for an API key with no weight), name and kind, when it resets
 * (a dash when not limited; an API key shows out-of-credit once its run failed with "Credit
 * balance is too low", until it is cleared), runs since midnight UTC, the env ids assigned to it or
 * eligible to use its environment-held secret, its last-seen 5-hour and 7-day usage as percentages,
 * then the pool env ids that may use it, then its
 * weight (a dash for an API key no order has ranked); ids comma-joined, and a dash
 * for an empty list or a window never read. No field can hold a value: the API has none to send.
 */
const credentialLine = (c: ClaudeCredentialSummary) =>
  [
    isRanked(c) ? c.position : "unranked",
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
    c.renewalDay === null ? "-" : `renews=${c.renewalDay}`,
  ].join(" ");

const onOff = (on: boolean) => (on ? "on" : "off");

export const claudeCredentials: AgentCommand = {
  options: { clear: { type: "boolean" } },
  prepare(positionals, values) {
    const [sub, ...rest] = positionals;
    if (values.clear && sub !== "renewal") {
      throw new UsageError(
        "--clear only goes with claude-credentials renewal",
        true,
      );
    }
    if (sub === "renewal") {
      const [name, raw, ...extra] = rest;
      const usage =
        "claude-credentials renewal takes <name> <day> (a whole number from 1 to 31), or <name> --clear";
      if (name === undefined || extra.length > 0)
        throw new UsageError(usage, true);
      if (values.clear === true) {
        if (raw !== undefined) throw new UsageError(usage, true);
        return async (api, _io, out) => {
          const cleared = await api.clearRenewalDay(name);
          out.result(cleared, `${cleared.name}: renewal day cleared`);
          return 0;
        };
      }
      const day = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!RenewalDay.safeParse(day).success) throw new UsageError(usage, true);
      return async (api, _io, out) => {
        const set = await api.setRenewalDay(name, day);
        out.result(
          set,
          `${set.name}: renews on day ${set.renewalDay} of the month`,
        );
        return 0;
      };
    }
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
          "claude-credentials set-weight takes <name> <weight>: a credential's name and a whole number from 1 to 100",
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
          "claude-credentials clear-weight takes <name>: a credential's name, as sky claude-credentials lists it",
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
    if (sub === "order") {
      const parsed = ClaudeOrderInput.safeParse({ order: rest });
      if (!parsed.success) {
        throw new UsageError(
          rest.length === 0
            ? "claude-credentials order takes credentials top first, each once"
            : `claude-credentials order: ${parsed.error.issues[0]?.message}`,
          true,
        );
      }
      return async (api, _io, out) => {
        try {
          const set = await api.setOrder(parsed.data.order);
          out.result(
            set,
            `order: ${set.order.map((name, i) => `${i + 1} ${name}`).join(", ")}`,
          );
          return 0;
        } catch (err) {
          if (!(err instanceof ApiError && err.code === "invalid_order")) {
            throw err;
          }
          return out.fail(
            err.code,
            out.json ? err.message : `${err.message} (${err.code})`,
            "sky claude-credentials order takes credentials top first, each once, as sky claude-credentials lists them",
          );
        }
      };
    }
    if (sub === "exhaust-first") {
      const [state, ...extra] = rest;
      if ((state !== "on" && state !== "off") || extra.length > 0) {
        throw new UsageError(
          "claude-credentials exhaust-first takes on or off",
          true,
        );
      }
      return async (api, _io, out) => {
        const set = await api.setExhaustFirst(state === "on");
        out.result(set, `exhaust-first: ${onOff(set.exhaustFirst)}`);
        return 0;
      };
    }
    if (sub !== undefined) {
      throw new UsageError(
        `unknown claude-credentials subcommand '${sub}'; they are clear-credit, set-weight, clear-weight, renewal, order and exhaust-first`,
        true,
      );
    }
    return async (api, _io, out) => {
      const list = await api.listClaudeCredentials();
      out.result(
        list,
        [
          `exhaust-first=${onOff(list.exhaustFirst)}`,
          ...byPosition(list.data).map(credentialLine),
        ].join("\n"),
      );
      return 0;
    };
  },
};
