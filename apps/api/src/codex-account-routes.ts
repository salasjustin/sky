import {
  CodexAccountCheckInput,
  type CodexAccountList,
  CodexAccountName,
} from "@sky/shared";
import type { Context } from "hono";
import { adminOnly } from "./auth.js";
import {
  CodexAccountError,
  type CodexAccountService,
} from "./codex-accounts.js";
import { apiError } from "./errors.js";
import { type AppEnv, factory } from "./factory.js";

const parseAccountName = (c: Context<AppEnv>, raw: string) => {
  const parsed = CodexAccountName.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false as const,
      response: apiError(
        c,
        400,
        "invalid_account_name",
        parsed.error.issues[0]?.message ?? "invalid Codex account name",
      ),
    };
  }
  return { ok: true as const, name: parsed.data };
};

const handleAccountError = (c: Context<AppEnv>, err: unknown) => {
  if (err instanceof CodexAccountError) {
    return apiError(c, err.httpStatus, err.code, err.message);
  }
  throw err;
};

/**
 * `/v1/codex-accounts` — admin-only management of named ChatGPT Codex subscriptions:
 * - `GET /` lists accounts with safe metadata (never tokens or device challenges)
 * - `GET /:name` returns one account's safe metadata
 * - `POST /:name/login` initiates a fresh official Codex device sign-in and returns the challenge
 *   strictly to the initiating admin (`Cache-Control: no-store`)
 * - `POST /:name/login/:loginId/poll` polls completion without repeating the user code
 * - `DELETE /:name/login/:loginId` cancels an in-flight device sign-in
 * - `POST /:name/check` checks account health, plan and optional serialized refresh
 * - `DELETE /:name` disconnects the account and deletes its encrypted credentials
 */
export function codexAccountRoutes(service: CodexAccountService) {
  return factory
    .createApp()
    .use("*", adminOnly)
    .get("/", (c) =>
      c.json({ data: service.list() } satisfies CodexAccountList, 200),
    )
    .get("/:name", (c) => {
      const checked = parseAccountName(c, c.req.param("name"));
      if (!checked.ok) return checked.response;
      const account = service.get(checked.name);
      if (!account) {
        return apiError(
          c,
          404,
          "not_found",
          `no Codex ChatGPT account named ${JSON.stringify(checked.name)}; connect one with sky codex-accounts connect ${checked.name}`,
        );
      }
      return c.json(account, 200);
    })
    .post("/:name/login", async (c) => {
      const checked = parseAccountName(c, c.req.param("name"));
      if (!checked.ok) return checked.response;
      try {
        const started = await service.startLogin(checked.name);
        c.header("cache-control", "no-store");
        return c.json(started, 201);
      } catch (err) {
        return handleAccountError(c, err);
      }
    })
    .post("/:name/login/:loginId/poll", async (c) => {
      const checked = parseAccountName(c, c.req.param("name"));
      if (!checked.ok) return checked.response;
      const loginId = c.req.param("loginId");
      const polled = await service.pollLogin(checked.name, loginId);
      if (!polled) {
        return apiError(
          c,
          404,
          "not_found",
          "no active Codex device sign-in matches this account and loginId",
        );
      }
      c.header("cache-control", "no-store");
      return c.json(polled, 200);
    })
    .delete("/:name/login/:loginId", async (c) => {
      const checked = parseAccountName(c, c.req.param("name"));
      if (!checked.ok) return checked.response;
      const cancelled = await service.cancelLogin(
        checked.name,
        c.req.param("loginId"),
      );
      if (!cancelled) {
        return apiError(
          c,
          404,
          "not_found",
          "no active Codex device sign-in matches this account and loginId",
        );
      }
      return c.json({ cancelled: true as const }, 200);
    })
    .post("/:name/check", async (c) => {
      const checked = parseAccountName(c, c.req.param("name"));
      if (!checked.ok) return checked.response;
      let input: { refresh?: boolean; clearLimit?: boolean } = {};
      const rawBody = await c.req.text();
      if (rawBody.trim() !== "") {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody);
        } catch {
          return apiError(
            c,
            400,
            "invalid_json",
            "request body is not valid JSON",
          );
        }
        const parsed = CodexAccountCheckInput.safeParse(parsedJson);
        if (!parsed.success) {
          return apiError(
            c,
            400,
            "invalid_request",
            parsed.error.issues[0]?.message ?? "invalid check request",
          );
        }
        input = parsed.data;
      }
      try {
        const result = await service.checkAccount(checked.name, input);
        if (!result) {
          return apiError(
            c,
            404,
            "not_found",
            `no Codex ChatGPT account named ${JSON.stringify(checked.name)}; connect one with sky codex-accounts connect ${checked.name}`,
          );
        }
        return c.json(result, 200);
      } catch (err) {
        return handleAccountError(c, err);
      }
    })
    .delete("/:name", async (c) => {
      const checked = parseAccountName(c, c.req.param("name"));
      if (!checked.ok) return checked.response;
      const result = await service.disconnect(checked.name);
      if (!result) {
        return apiError(
          c,
          404,
          "not_found",
          `no Codex ChatGPT account named ${JSON.stringify(checked.name)}`,
        );
      }
      return c.json(result, 200);
    });
}
