const pad = (n: number) => String(n).padStart(2, "0");

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** The browser's local time, 24-hour: "10:44". Written out so the page reads the same in every locale. */
export const clock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** "10:44:12". */
export const clockSeconds = (ms: number) => {
  const d = new Date(ms);
  return `${clock(ms)}:${pad(d.getSeconds())}`;
};

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/** "13:20" for today, "Mon 02:30" for tomorrow, else "Wed 9 Dec 14:00". */
export function when(ms: number, now: number) {
  const d = new Date(ms);
  if (sameDay(d, new Date(now))) return clock(ms);
  if (sameDay(d, new Date(now + 24 * 60 * 60 * 1000)))
    return `${DAYS[d.getDay()]} ${clock(ms)}`;
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${clock(ms)}`;
}

/** How long something has lasted, in whole minutes: "42 minutes", "1 hour 5 minutes". */
export function minutes(ms: number) {
  const total = Math.max(0, Math.floor(ms / 60_000));
  if (total < 1) return "less than a minute";
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (total < 60) return unit(total, "minute");
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0
    ? unit(hours, "hour")
    : `${unit(hours, "hour")} ${unit(rest, "minute")}`;
}

/** What is left of a window, in whole minutes down: "5d 3h left", "1h 12m left", "42m left", "Under 1m left". */
export function timeLeft(ms: number) {
  const total = Math.max(0, Math.floor(ms / 60_000));
  if (total < 1) return "Under 1m left";
  const days = Math.floor(total / (24 * 60));
  const hours = Math.floor((total % (24 * 60)) / 60);
  const rest = total % 60;
  if (days > 0) return `${days}d ${hours}h left`;
  if (hours > 0) return `${hours}h ${rest}m left`;
  return `${rest}m left`;
}

/** What is left of a window as a headline: "Resets in 4d 1h", "Resets in 1h 8m", "Resets in 42m", "Resets in under 1m". */
export function resetsIn(ms: number) {
  const total = Math.max(0, Math.floor(ms / 60_000));
  if (total < 1) return "Resets in under 1m";
  const days = Math.floor(total / (24 * 60));
  const hours = Math.floor((total % (24 * 60)) / 60);
  const rest = total % 60;
  if (days > 0) return `Resets in ${days}d ${hours}h`;
  if (hours > 0) return `Resets in ${hours}h ${rest}m`;
  return `Resets in ${rest}m`;
}

const startOfDay = (ms: number) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
};

const ordinal = (n: number) => {
  const teens = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teens ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
};

/** The next date at or after today's that falls on `day` of a month, a short month's last day standing in for a day it lacks. */
function nextRenewal(day: number, now: number) {
  const today = startOfDay(now);
  const on = (year: number, month: number) =>
    new Date(
      year,
      month,
      Math.min(day, new Date(year, month + 1, 0).getDate()),
    );
  const thisMonth = on(today.getFullYear(), today.getMonth());
  return thisMonth >= today
    ? thisMonth
    : on(today.getFullYear(), today.getMonth() + 1);
}

/**
 * The renewal line and the day it names: "Renews in 6 days", "Renews tomorrow", "Renews today", with
 * the exact date for a hover: "Fri 18 Dec, renews on the 18th each month".
 */
export function renewal(day: number, now: number) {
  const at = nextRenewal(day, now);
  const today = startOfDay(now);
  // calendar days, so a clock change inside the span doesn't move the count
  const days = Math.round(
    (Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) -
      Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) /
      86_400_000,
  );
  const text =
    days === 0
      ? "Renews today"
      : days === 1
        ? "Renews tomorrow"
        : `Renews in ${days} days`;
  return {
    text,
    exact: `${DAYS[at.getDay()]} ${at.getDate()} ${MONTHS[at.getMonth()]}, renews on the ${ordinal(day)} each month`,
  };
}

/** A duration as the "For" column writes it: "under 1 min", "42 min", "3 h 10 min", "3 h". */
export function shortSpan(ms: number) {
  const total = Math.max(0, Math.floor(ms / 60_000));
  if (total < 1) return "under 1 min";
  if (total < 60) return `${total} min`;
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** How long ago, as a panel's times read: "just now", "6 min ago", "1 h 49 min ago". */
export const ago = (ms: number) =>
  ms < 60_000 ? "just now" : `${shortSpan(ms)} ago`;
