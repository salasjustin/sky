import { dayAndTime } from "./time.js";

export type Window = { utilization: number; resetsAt: string | null };

export type Credential = {
  name: string;
  kind: "subscription" | "api-key";
  limitedUntil: string | null;
  outOfCredit: boolean;
  weight: number | null;
  /** When the weight was last set; null when it never was. */
  weightChangedAt?: string | null;
  usage: { fiveHour: Window | null; sevenDay: Window | null } | null;
};

export const MIN_WEIGHT = 1;
export const MAX_WEIGHT = 100;

export type Row = {
  credential: Credential;
  /** The weight shown: the edit when there is one, else the saved weight. */
  weight: number;
  saved: number;
  /** Position among the subscriptions with the weights shown, from 1. */
  position: number;
  /** Position with the saved weights. */
  savedPosition: number;
  changed: boolean;
};

export const ordinal = (n: number) =>
  n === 1 ? "1st" : n === 2 ? "2nd" : n === 3 ? "3rd" : `${n}th`;

/** How spent a subscription is: the larger of its two windows, a window past its reset counting as new. Unread counts as worst, as the pool ranks it. */
function score(c: Credential, now: number) {
  if (!c.usage) return 2;
  const spent = (w: Window | null) =>
    !w || (w.resetsAt !== null && Date.parse(w.resetsAt) <= now)
      ? 0
      : w.utilization;
  return Math.max(spent(c.usage.fiveHour), spent(c.usage.sevenDay));
}

/** Subscriptions in the order Sky uses them: highest weight first, then most headroom, then as listed (as `claude-pool.ts` sorts). */
function rank(
  list: Credential[],
  weightOf: (c: Credential) => number,
  now: number,
) {
  return list
    .map((credential, order) => ({
      credential,
      order,
      weight: weightOf(credential),
      score: score(credential, now),
    }))
    .sort(
      (a, b) => b.weight - a.weight || a.score - b.score || a.order - b.order,
    );
}

const weightOf = (c: Credential) => c.weight ?? MIN_WEIGHT;

/** The subscription rows in order, with the edits applied; API keys are not here. */
export function subscriptionRows(
  credentials: Credential[],
  edits: ReadonlyMap<string, number>,
  now: number,
): Row[] {
  const subs = credentials.filter((c) => c.kind === "subscription");
  const saved = new Map(
    rank(subs, weightOf, now).map((r, i) => [r.credential.name, i + 1]),
  );
  const rows = rank(subs, (c) => edits.get(c.name) ?? weightOf(c), now).map(
    (r, i) => ({
      credential: r.credential,
      weight: r.weight,
      saved: weightOf(r.credential),
      position: i + 1,
      savedPosition: saved.get(r.credential.name) ?? i + 1,
      changed: r.weight !== weightOf(r.credential),
    }),
  );
  // the rows stay where they were while weights are edited; only their order labels move
  return rows.sort((a, b) => a.savedPosition - b.savedPosition);
}

export const apiKeys = (credentials: Credential[]) =>
  credentials.filter((c) => c.kind === "api-key");

export const clampWeight = (n: number) =>
  Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, Math.round(n)));

/** The weight that puts `name` ahead of every subscription: the highest shown now, plus one, at most 100. */
export function useFirstWeight(rows: Row[], name: string) {
  const others = rows.filter((r) => r.credential.name !== name);
  const highest = Math.max(MIN_WEIGHT, ...others.map((r) => r.weight));
  return clampWeight(highest + 1);
}

/** The newest time any subscription's weight was set, or null when none ever was. */
export function lastWeightChange(credentials: Credential[]) {
  const times = credentials.flatMap((c) =>
    c.weightChangedAt ? [Date.parse(c.weightChangedAt)] : [],
  );
  return times.length === 0 ? null : Math.max(...times);
}

export const isLimited = (c: Credential, now: number) =>
  c.limitedUntil !== null && Date.parse(c.limitedUntil) > now;

const byPosition = (rows: Row[]) =>
  rows.slice().sort((a, b) => a.position - b.position);

/** The sentence under the title: who is used first, and who is limited. */
export function finding(rows: Row[], now: number) {
  if (rows.length === 0) return "This server holds no subscriptions.";
  const available = byPosition(rows).find((r) => !isLimited(r.credential, now));
  const parts: string[] = [];
  if (available)
    parts.push(`The ${available.credential.name} subscription is used first.`);
  else parts.push("Every subscription is limited.");
  for (const r of rows) {
    if (isLimited(r.credential, now) && r.credential.limitedUntil)
      parts.push(
        `The ${r.credential.name} subscription is limited until ${dayAndTime(Date.parse(r.credential.limitedUntil))}.`,
      );
  }
  return parts.join(" ");
}

/** What saving does, said before it is done. */
export function saveSummary(rows: Row[]) {
  const changed = rows.filter((r) => r.changed);
  const ordered = byPosition(rows);
  const first = ordered[0];
  const second = ordered[1];
  if (first && first.savedPosition !== 1)
    return second
      ? `Saving makes the ${first.credential.name} subscription first, then ${second.credential.name}.`
      : `Saving makes the ${first.credential.name} subscription first.`;
  const [only] = changed;
  if (changed.length === 1 && only)
    return `Saving changes the weight of ${only.credential.name} from ${only.saved} to ${only.weight}.`;
  return `Saving changes ${changed.length} weights.`;
}
