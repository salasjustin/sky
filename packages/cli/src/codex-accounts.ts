import { CodexAccountName, type CodexAccountSummary } from "@sky/shared";
import type { AgentCommand } from "./agent.js";
import { UsageError } from "./output.js";

const summary = (account: CodexAccountSummary) =>
  [
    account.name,
    account.status,
    account.planType,
    account.limitedUntil ?? "-",
  ].join(" ");

export const codexAccounts: AgentCommand = {
  options: { yes: { type: "boolean" } },
  prepare([command, raw, ...extra], values) {
    if (values.yes && command !== "disconnect") {
      throw new UsageError("--yes only applies to disconnect", true);
    }
    if (command === undefined) {
      return async (api, _io, out) => {
        const list = await api.codexAccounts();
        out.result(list, list.data.map(summary).join("\n") || "No accounts");
        return 0;
      };
    }
    const parsed = CodexAccountName.safeParse(raw);
    if (!parsed.success || extra.length) {
      throw new UsageError("Expected one valid Codex account name", true);
    }
    const name = parsed.data;
    if (command === "disconnect") {
      if (!values.yes) throw new UsageError("Disconnect requires --yes", true);
      return async (api, _io, out) => {
        const result = await api.disconnectCodex(name);
        out.result(
          result,
          `Disconnected ${name} (${result.environments.length} assignments)`,
        );
        return 0;
      };
    }
    if (command === "check") {
      return async (api, _io, out) => {
        const check = await api.checkCodex(name);
        out.result(
          check,
          `${summary(check.account)} ${check.usable ? "available" : "unavailable"}`,
        );
        return check.usable ? 0 : 1;
      };
    }
    if (command !== "connect")
      throw new UsageError("Unknown Codex command", true);
    return async (api, io, out) => {
      if (out.json || !io.stdin.isTTY || !io.stderrIsTTY) {
        throw new UsageError(
          "Use a private terminal without --json to connect",
        );
      }
      const login = await api.connectCodex(name);
      const url = new URL(login.verificationUrl);
      if (
        url.origin !== "https://auth.openai.com" ||
        url.username ||
        url.password ||
        !/^clg_[A-Za-z0-9_-]+$/.test(login.loginId) ||
        !/^[A-Za-z0-9-]{1,32}$/.test(login.userCode)
      ) {
        return out.fail("bad_response", "Unexpected Codex sign-in challenge");
      }
      io.stderr(`Open ${url.href} and enter ${login.userCode} privately.\n`);
      const deadline = Math.min(
        Date.parse(login.expiresAt),
        io.now() + 900_000,
      );
      let interval = login.intervalSeconds;
      while (io.now() < deadline) {
        await io.sleep(Math.min(interval * 1000, deadline - io.now()));
        if (io.now() >= deadline) break;
        const poll = await api.pollCodex(name, login.loginId);
        if (poll.status === "pending") {
          interval = poll.intervalSeconds;
          continue;
        }
        if (poll.status === "connected" && poll.account.name === name) {
          out.result(poll.account, summary(poll.account));
          return 0;
        }
        return out.fail("login_failed", "Codex sign-in did not complete");
      }
      return out.fail("login_expired", "Codex sign-in expired");
    };
  },
};
