export type Window = { utilization: number; resetsAt: string | null };

/** Whose runs an account serves: Claude Code's, agy's, or Codex's and fx's. */
export type Provider = "claude" | "gemini" | "gateway";

export type Credential = {
  name: string;
  kind: "subscription" | "api-key";
  /** Whose runs it serves; a server that doesn't say serves Claude Code's. */
  provider?: Provider;
  /** The account's email; null while the server knows none. */
  email: string | null;
  limitedUntil: string | null;
  outOfCredit: boolean;
  /** Where Sky uses it among every credential, from 1; null from a server that doesn't say. */
  position?: number | null;
  /** The day of the month it renews on; null or absent when none is on file. */
  renewalDay?: number | null;
  /**
   * Environments assigned to a server-held row, or able to use an environment-held row: Codex and fx
   * holders for the gateway, agy holders for the Google rows.
   */
  environments?: { id: string; name: string }[];
  usage: {
    fiveHour: Window | null;
    sevenDay: Window | null;
    daily?: Window | null;
  } | null;
};

/** What `GET /v1/claude-credentials` answers. */
export type CredentialList = { data: Credential[]; exhaustFirst?: boolean };

export const providerOf = (c: Pick<Credential, "provider">): Provider =>
  c.provider ?? "claude";

/** The credential the Google account is listed under, and the Gemini API key. */
const GOOGLE = "google";
const GEMINI_KEY = "gemini-api-key";
const GATEWAY = "ai-gateway";

/** "default (hi@)" is shown as it is; environment-held rows have their own names, and other API keys read "API key" or "API key work". */
export function displayName(c: Pick<Credential, "name" | "kind">) {
  if (c.name === GOOGLE) return "Google account";
  if (c.name === GEMINI_KEY) return "Gemini API key";
  if (c.name === GATEWAY) return "Vercel AI Gateway";
  if (c.kind !== "api-key") return c.name;
  const named = /^api-key:(.+)$/.exec(c.name)?.[1];
  return named ? `API key ${named}` : "API key";
}

/** How a row names a credential: its account's email, else its name. */
export const accountName = (c: Pick<Credential, "name" | "kind" | "email">) =>
  c.email ?? displayName(c);

/** The name on a row: an API key with no email shows its own name ("Default" for the plain key), since the tag beside it already says "API key". */
export function rowName(c: Pick<Credential, "name" | "kind" | "email">) {
  if (c.kind !== "api-key" || c.email) return accountName(c);
  if (c.name === GEMINI_KEY) return "Gemini";
  if (c.name === GATEWAY) return "Vercel AI Gateway";
  return /^api-key:(.+)$/.exec(c.name)?.[1] ?? "Default";
}

/** Every credential in the order Sky uses them: by the server's position, else as listed. */
export function inOrder(list: Credential[]): Credential[] {
  return list
    .map((c, i) => ({ c, i }))
    .sort(
      (a, b) =>
        (a.c.position ?? Number.MAX_SAFE_INTEGER) -
          (b.c.position ?? Number.MAX_SAFE_INTEGER) || a.i - b.i,
    )
    .map(({ c }) => c);
}

/** `order` with the item at `from` taken out and put at `to` (both 0-based). */
export function move<T>(order: readonly T[], from: number, to: number): T[] {
  const next = order.slice();
  const [item] = next.splice(from, 1);
  if (item === undefined) return next;
  next.splice(Math.max(0, Math.min(next.length, to)), 0, item);
  return next;
}

export const sameOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((name, i) => name === b[i]);

export const isLimited = (c: Credential, now: number) =>
  c.limitedUntil !== null && Date.parse(c.limitedUntil) > now;

/** A status shows only when there is one: a row with none is available. */
export type Status =
  | { kind: "available" }
  | { kind: "limited"; until: number }
  | { kind: "no-credit" };

export function statusOf(c: Credential, now: number): Status {
  if (c.outOfCredit) return { kind: "no-credit" };
  if (isLimited(c, now) && c.limitedUntil)
    return { kind: "limited", until: Date.parse(c.limitedUntil) };
  return { kind: "available" };
}

/** How much of a window is left, as a whole percent from 0 to 100; a window whose reset has passed is whole again. */
export function leftOf(window: Window, now: number): number {
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : null;
  if (reset !== null && reset <= now) return 100;
  return Math.min(100, Math.max(0, 100 - Math.round(window.utilization * 100)));
}

/** How a bar is coloured by the share left: red under 20%, orange to 79%, green from 80%. */
export type Left = "low" | "mid" | "full";

export function leftTone(left: number): Left {
  if (left < 20) return "low";
  if (left < 80) return "mid";
  return "full";
}

/** One usage window of an account, labelled as its provider labels it. */
export type UsageWindow = {
  key: "m5" | "m7" | "md";
  label: string;
  window: Window;
};

/**
 * The windows an account reports, in the order they read; empty when it reports none, which the page
 * shows as an empty dashed track. An API key has no windows to report.
 */
export function windowsOf(c: Credential): UsageWindow[] {
  if (c.kind === "api-key" || !c.usage) return [];
  const { fiveHour, sevenDay, daily } = c.usage;
  return [
    fiveHour ? { key: "m5" as const, label: "5-hour", window: fiveHour } : null,
    sevenDay ? { key: "m7" as const, label: "7-day", window: sevenDay } : null,
    daily ? { key: "md" as const, label: "Daily", window: daily } : null,
  ].filter((w) => w !== null);
}

/** What a screen reader hears for the small summary of a row: each window and its share left. */
export function summaryLabel(c: Credential, now: number): string {
  const windows = windowsOf(c);
  return windows.length === 0
    ? "Usage not reported"
    : windows
        .map((w) => `${w.label} ${leftOf(w.window, now)}% left`)
        .join(", ");
}
