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

/** A duration as the "For" column writes it: "under 1 min", "42 min", "3 h 10 min", "3 h". */
export function shortSpan(ms: number) {
  const total = Math.max(0, Math.floor(ms / 60_000));
  if (total < 1) return "under 1 min";
  if (total < 60) return `${total} min`;
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}
