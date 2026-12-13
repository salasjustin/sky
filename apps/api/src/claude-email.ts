import { claudeAccountEmails, type Db } from "@sky/db";
import {
  isApiKeyCredential,
  isGeminiCredential,
  isKeyCredential,
} from "@sky/shared";
import { eq } from "drizzle-orm";
import { tokenOf } from "./claude-credentials.js";
import type { Config } from "./config.js";
import { liveEvents } from "./live-events.js";

export const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const PROFILE_TIMEOUT_MS = 5_000;

/** How long a found email is served before it is looked up again. */
export const EMAIL_FOUND_TTL_MS = 24 * 60 * 60_000;
/** How long a lookup that found no email (or failed with none to keep) holds before the next one. */
export const EMAIL_MISSING_TTL_MS = 60 * 60_000;

/** What the profile lookup learned: the account's email, or null for none; `refused` is a token without the `user:profile` scope. */
export type ProfileAnswer =
  | { kind: "email"; email: string | null }
  | { kind: "refused"; status: number };

/**
 * Asks Anthropic for the profile behind a subscription token. Throws when there is no answer, or one
 * that is neither a refusal nor JSON; the message never holds the token.
 */
export async function fetchProfileEmail(token: string): Promise<ProfileAnswer> {
  const res = await fetch(PROFILE_URL, {
    headers: {
      authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
  }).catch((err: unknown) => {
    throw new Error(
      `no answer from the profile lookup: ${err instanceof Error ? err.name : "error"}`,
    );
  });
  if (res.status === 401 || res.status === 403) {
    // read to the end, so the connection is released
    await res.text().catch(() => "");
    return { kind: "refused", status: res.status };
  }
  if (!res.ok) {
    await res.text().catch(() => "");
    throw new Error(`the profile lookup answered ${res.status}`);
  }
  const body = (await res.json().catch(() => {
    throw new Error("the profile lookup answered with no JSON");
  })) as { account?: { email?: unknown } } | null;
  const email = body?.account?.email;
  return {
    kind: "email",
    email: typeof email === "string" && email !== "" ? email : null,
  };
}

/**
 * Each credential's account email, for `GET /v1/claude-credentials`. A subscription's is the one set in
 * the env, else the profile email cached in `claude_account_emails`, else null; `emailOf` never waits
 * on Anthropic, and starts a lookup in the background when the cached one is missing or stale (a day
 * for a found email, an hour for none), one at a time per subscription. An API key's is only the one
 * set in the env: a key reads no profile, and a key's name can't hold an email; the UI shows the name.
 */
export function createAccountEmails({
  db,
  config,
  log,
  lookup = fetchProfileEmail,
}: {
  db: Db;
  config: Config;
  log: (line: string) => void;
  /** The lookup itself; the real one asks Anthropic. */
  lookup?: (token: string) => Promise<ProfileAnswer>;
}) {
  const inFlight = new Map<string, Promise<void>>();

  const cachedRow = (name: string) =>
    db
      .select()
      .from(claudeAccountEmails)
      .where(eq(claudeAccountEmails.credential, name))
      .get();

  const save = (name: string, email: string | null, checkedAt: Date) => {
    const values = { email, checkedAt: checkedAt.toISOString() };
    db.insert(claudeAccountEmails)
      .values({ credential: name, ...values })
      .onConflictDoUpdate({
        target: claudeAccountEmails.credential,
        set: values,
      })
      .run();
  };

  async function run(name: string, token: string): Promise<void> {
    try {
      const answer = await lookup(token);
      const email = answer.kind === "email" ? answer.email : null;
      const before = cachedRow(name)?.email ?? null;
      save(name, email, new Date());
      if (email !== before) liveEvents.credentialsChanged("email");
    } catch (err) {
      log(
        `looking up the account email of Claude credential ${name} failed: ${err instanceof Error ? err.message : err}`,
      );
      try {
        // the attempt is recorded so the next waits its turn; an email found before is kept
        save(name, cachedRow(name)?.email ?? null, new Date());
      } catch {
        // the database closed under the lookup; nothing to record
      }
    }
  }

  /** Resolves once the subscription's cached email is fresh, or the lookup has failed; never throws. */
  function refresh(name: string, now: Date = new Date()): Promise<void> {
    if (
      isApiKeyCredential(name) ||
      isGeminiCredential(name) ||
      config.accountEmails[name] !== undefined
    ) {
      return Promise.resolve();
    }
    const row = cachedRow(name);
    const ttl = row?.email ? EMAIL_FOUND_TTL_MS : EMAIL_MISSING_TTL_MS;
    if (row && now.getTime() - Date.parse(row.checkedAt) < ttl) {
      return Promise.resolve();
    }
    const token = tokenOf(config, name);
    if (!token) return Promise.resolve();
    const held = inFlight.get(name);
    if (held) return held;
    const started = run(name, token).finally(() => inFlight.delete(name));
    inFlight.set(name, started);
    return started;
  }

  return {
    refresh,
    /** The credential's email as it stands; a subscription's stale or missing one is looked up behind the answer. */
    emailOf(name: string): string | null {
      const set = config.accountEmails[name];
      if (set !== undefined) return set;
      // a key reads no profile, and Google's account has no Anthropic token to ask with
      if (isKeyCredential(name) || isGeminiCredential(name)) return null;
      void refresh(name);
      return cachedRow(name)?.email ?? null;
    },
  };
}

export type AccountEmails = ReturnType<typeof createAccountEmails>;
