export type Window = { utilization: number; resetsAt: string | null };

export type Credential = {
  name: string;
  kind: "subscription" | "api-key";
  /** The account's email; null while the server knows none. */
  email: string | null;
  limitedUntil: string | null;
  outOfCredit: boolean;
  /** Where Sky uses it among every credential, from 1; null from a server that doesn't say. */
  position?: number | null;
  usage: { fiveHour: Window | null; sevenDay: Window | null } | null;
};

/** What `GET /v1/claude-credentials` answers. */
export type CredentialList = { data: Credential[]; exhaustFirst?: boolean };

/** "default (hi@)" is shown as it is; an API key reads "API key" or "API key work". */
export function displayName(c: Pick<Credential, "name" | "kind">) {
  if (c.kind !== "api-key") return c.name;
  const named = /^api-key:(.+)$/.exec(c.name)?.[1];
  return named ? `API key ${named}` : "API key";
}

/** How a row names a credential: its account's email, else its name. */
export const accountName = (c: Pick<Credential, "name" | "kind" | "email">) =>
  c.email ?? displayName(c);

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

/** The order split in two: subscriptions, then the API keys used once every subscription is out. */
export function grouped(order: Credential[]) {
  return {
    subscriptions: order.filter((c) => c.kind !== "api-key"),
    apiKeys: order.filter((c) => c.kind === "api-key"),
  };
}

export const sameOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((name, i) => name === b[i]);

export const isLimited = (c: Credential, now: number) =>
  c.limitedUntil !== null && Date.parse(c.limitedUntil) > now;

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

/** The heading: the top row's name, which the page sets apart, and the words after it. */
export function heading(
  order: Credential[],
  exhaustFirst: boolean,
): { name: string | null; rest: string } {
  const top = order[0];
  if (!top) return { name: null, rest: "No credentials" };
  if (exhaustFirst) return { name: accountName(top), rest: " is used first" };
  // with the switch off an API key is the last resort, wherever it is ranked
  return top.kind === "api-key"
    ? { name: null, rest: "Subscriptions are preferred" }
    : { name: accountName(top), rest: " is preferred" };
}

/** The line under the switch, which sits on the top row and so needs no name. */
export function switchNote(top: Credential, exhaustFirst: boolean) {
  if (exhaustFirst) return "Used until it's limited, then the next";
  return top.kind === "api-key"
    ? "Subscriptions come first, spread by what each has left. API keys are used only once every subscription is out"
    : "Use is spread by what each has left, and API keys are used only once every subscription is out";
}
