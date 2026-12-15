import { createHmac } from "node:crypto";
import {
  agents,
  apiKeys,
  type Db,
  events,
  runRequests,
  runs,
  webhookDeliveries,
  webhooks,
} from "@sky/db";
import type {
  AgentId,
  DeliveryErrorKind,
  EnvironmentId,
  Event,
  EventType,
  RequestId,
  WebhookFormat,
} from "@sky/shared";
import { STALE_ERROR_PREFIX } from "@sky/shared";
import { and, asc, eq, gte, isNull, lt, lte, ne } from "drizzle-orm";
import { open, type Sealed, webhookSecretAad } from "./crypto.js";
import { presentEvent } from "./run-events.js";
import { recordEvent, type Tx } from "./runs.js";
import {
  BlockedAddressError,
  guardedAgent,
  type LookupFn,
  type RefusalKind,
  refusalOf,
  scrubAddresses,
} from "./webhook-url.js";

const TICK_MS = 5_000;
const BATCH = 20;
const TIMEOUT_MS = 30_000;
// 10 s doubling to the 1 h cap spans about a day over 30 attempts. A 429 spends an attempt like any
// failure, and the row that got it waits its `Retry-After` instead of the backoff when that parses,
// clamped to 5 s to 1 h (`retryAfterMs`). Whole seconds parse, and so does any date `Date.parse`
// reads, an HTTP-date included; a decimal or signed number such as "1.5" or "-1" is not read as
// seconds, and V8's lenient date parser may take it for a past date (5 s) or reject it (the
// backoff). A header that does not parse, such as "120s" or "", backs off as usual. A receiver
// answering 429 with a short `Retry-After` can take a row to its 30th attempt within minutes, and
// a 429 on that 30th attempt fails the row and neither waits nor holds. On any earlier attempt, the
// webhook's other rows pending at that moment are held until that row's next try (a row enqueued
// during the hold is not: SKY-366) and spend nothing while held, but they come due together when
// the hold ends, and each answered 429 again spends an attempt and holds the rest again: the queue
// behind a rate-limited receiver is slowed, not spared
const MAX_ATTEMPTS = 30;
const FIRST_RETRY_MS = 10_000;
const MAX_RETRY_MS = 3_600_000;
// A delivery whose event is older than this is dropped without its next attempt, whatever its
// attempts left; one of `NEVER_STALE` is exempt. By the backoff alone, a delivery first tried as its
// event happens gets 13 to 16 attempts inside it (14 without jitter, the last ones an hour apart);
// one a backlog holds up gets fewer, as few as none. The next attempt comes due past the cap and
// drops, about an hour past it at most, since hourly retries are jittered 0.8 to 1.2. So the last
// attempt inside the cap comes at least 4.8 h (6 h less a 72-minute hourly delay) after the event: a
// receiver back within 4.8 h of an event still gets it, within about an hour of recovering. One
// down longer can lose the outage's earliest events, and catches up from `GET /v1/events` instead
// of being woken for each of up to a day of stale events. The cap is under the day the backoff
// spans, so it ends a delivery before the backoff's 30th attempt would. These counts assume the
// backoff: a row answered 429 with a short `Retry-After` waits that instead, so it can spend all 30
// attempts inside the cap and fail at the 30th before ever reaching it.
const MAX_AGE_MS = 6 * 3_600_000;
// The events that end a run or close a request. Each tells a receiver the wait or the run is over:
// late is harmless, and missing it leaves a receiver that heard `run.waiting` waiting on a request or
// a run that is over. The API's own endings (a stop, a wait timeout) send `run.stopped` or
// `run.failed` and no `run.withdrawn`, and an answer sends `run.resumed`, so all five are exempt; they
// still give up after 30 attempts.
const NEVER_STALE: ReadonlySet<EventType> = new Set([
  "run.resumed",
  "run.withdrawn",
  "run.finished",
  "run.failed",
  "run.stopped",
]);
// the CHECK on webhook_deliveries.last_error
const MAX_ERROR_LENGTH = 1000;
// A give-up's `runner.warning` goes out at most once per webhook and event type in this long; the
// ones held back are counted into the next. A receiver rejecting `run.waiting` and taking the rest
// gives up each time a request closes, every few minutes, unflagged: the hourly warning, and the
// count a held give-up adds to the next one, are all that report it.
const WARN_WINDOW_MS = 3_600_000;

/**
 * The `Sky-Signature` header for one delivery: `t=<unix seconds>,v1=<hex>`, where hex is
 * HMAC-SHA256 keyed with the UTF-8 bytes of `key` over `<t>.<raw body>`. A receiver recomputes it
 * over the exact bytes it received and rejects a `t` too far from its own clock.
 */
export function signatureHeader(key: string, body: string, t: number): string {
  const v1 = createHmac("sha256", key).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

/**
 * The `webhook-signature` header of a Standard Webhooks delivery: `v1,<base64>`, the base64 of
 * HMAC-SHA256 keyed with the secret's decoded bytes over `<webhook-id>.<webhook-timestamp>.<body>`.
 */
export function standardSignature(
  key: Buffer,
  id: string,
  t: number,
  body: string,
): string {
  const v1 = createHmac("sha256", key).update(`${id}.${t}.${body}`).digest();
  return `v1,${v1.toString("base64")}`;
}

/**
 * The `x-openbot-signature` header of an OpenBot delivery: `sha256=<hex>` of HMAC-SHA256 keyed
 * with the secret's raw UTF-8 bytes (not base64-decoded) over `<timestamp>.<delivery id>.<body>`.
 */
export function openbotSignature(
  secret: string,
  id: string,
  t: number,
  body: string,
): string {
  const hex = createHmac("sha256", secret)
    .update(`${t}.${id}.${body}`)
    .digest("hex");
  return `sha256=${hex}`;
}

/** The key bytes of a `whsec_<base64>` secret. */
export const secretBytes = (secret: string): Buffer =>
  Buffer.from(secret.slice("whsec_".length), "base64");

/** Backoff before the next try after `attempts` failures: 10s doubling to a 1h cap, ±20% by `random` in [0, 1). */
export function retryDelayMs(attempts: number, random: number): number {
  const base = Math.min(FIRST_RETRY_MS * 2 ** (attempts - 1), MAX_RETRY_MS);
  return base * (0.8 + 0.4 * random);
}

/**
 * The wait a 429's `Retry-After` asks for, as whole seconds or a date `Date.parse` reads, measured
 * from `now`, clamped to [5 s, 1 h]; null when absent or unparseable. The floor is the drain tick:
 * a shorter wait comes due again within the same drain, and a receiver answering 0 would spend
 * every attempt in a second.
 */
export function retryAfterMs(header: string | null, now: Date): number | null {
  if (header === null) return null;
  const value = header.trim();
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - now.getTime();
  if (Number.isNaN(ms)) return null;
  return Math.min(Math.max(ms, TICK_MS), MAX_RETRY_MS);
}

/** Enqueues one pending delivery per subscription to `type`, in the transaction that stored the event. */
export function enqueueDeliveries(
  tx: Tx,
  eventId: number,
  type: EventType,
  at: string,
): number {
  const subscribers = tx
    .select({
      id: webhooks.id,
      eventTypes: webhooks.eventTypes,
      environmentIds: webhooks.environmentIds,
      ownerKeyId: webhooks.ownerKeyId,
    })
    .from(webhooks)
    // a create racing its key's revoke can land after the revoke deleted the key's webhooks
    .leftJoin(apiKeys, eq(apiKeys.id, webhooks.ownerKeyId))
    .where(isNull(apiKeys.revokedAt))
    .all()
    .filter((w) => w.eventTypes.includes(type));
  if (subscribers.length === 0) return 0;
  const agent = tx
    .select({ envId: agents.envId, ownerKeyId: agents.ownerKeyId })
    .from(events)
    .innerJoin(runs, eq(runs.id, events.runId))
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(eq(events.id, eventId))
    .get();
  // an issued key's webhook hears only its own agents; an admin's (null owner) hears every agent
  const matching = subscribers.filter(
    (w) =>
      (w.environmentIds === null ||
        (agent && w.environmentIds.includes(agent.envId))) &&
      (w.ownerKeyId === null || w.ownerKeyId === agent?.ownerKeyId),
  );
  if (matching.length === 0) return 0;
  tx.insert(webhookDeliveries)
    .values(
      matching.map((w) => ({
        webhookId: w.id,
        eventId,
        status: "pending" as const,
        nextAttemptAt: at,
      })),
    )
    .onConflictDoNothing({
      target: [webhookDeliveries.webhookId, webhookDeliveries.eventId],
    })
    .run();
  return matching.length;
}

/** The refusal an error or its cause carries; its kind is the whole `last_error` text of a refused delivery. */
const refusalKind = (err: unknown): RefusalKind | null => {
  if (err instanceof BlockedAddressError) return err.kind;
  return err instanceof Error && err.cause !== undefined
    ? refusalKind(err.cause)
    : null;
};

/**
 * Why a fetch failed, from its cause. Node's connect to a host with several addresses, when none
 * connects, fails with an `AggregateError` whose message is empty: its per-address errors and its
 * `code` say why instead.
 */
const causeText = (cause: Error): string => {
  if (cause.message) return cause.message;
  const each =
    cause instanceof AggregateError
      ? cause.errors
          .filter((e): e is Error => e instanceof Error && e.message !== "")
          .map((e) => e.message)
      : [];
  if (each.length > 0) return each.join(", ");
  return "code" in cause && typeof cause.code === "string" ? cause.code : "";
};

/** The text stored as `last_error` for a failed attempt, with addresses and `host:port` pairs scrubbed out. */
export const describeError = (err: unknown): string => {
  const refusal = refusalKind(err);
  if (refusal) return refusal;
  if (err instanceof Error && err.name === "TimeoutError") {
    return `timed out after ${TIMEOUT_MS / 1000}s`;
  }
  // fetch's own message is a bare "fetch failed"; the cause says why
  const cause = err instanceof Error ? err.cause : undefined;
  const text =
    cause instanceof Error ? `${err}: ${causeText(cause)}` : `${err}`;
  return scrubAddresses(text).slice(0, MAX_ERROR_LENGTH);
};

const errorKinds: [RegExp, DeliveryErrorKind][] = [
  // a refusal's whole stored text is its kind
  [/^blocked_address$/, "blocked_address"],
  [/^url_not_allowed$/, "url_not_allowed"],
  [/timed out|timeout|ETIMEDOUT/i, "timeout"],
  [/ECONNREFUSED/, "connection_refused"],
  [/ECONNRESET|EPIPE|socket hang up|other side closed/i, "connection_reset"],
  [/ENOTFOUND|EAI_AGAIN|EAI_NODATA|getaddrinfo/, "dns"],
  [/certificate|\bSSL\b|\bTLS\b|self[- ]signed|ERR_TLS/i, "tls"],
];

/** Whether `error` is the `last_error` of a delivery dropped unsent; see `staleness`. */
export const isStale = (error: string | null) =>
  error?.startsWith(STALE_ERROR_PREFIX) ?? false;

/** What joins a drop's `stale: <why>` to the error its last attempt kept, if it kept one. */
const KEPT_ERROR = "; last: ";

/**
 * The kind of a stored `last_error`, read from the text `describeError` wrote; null for no error.
 * A drop's `stale: <why>; last: <error>` is classified by the kept error after the first `; last: `
 * alone, so the why, which can name a closed request's id, never reaches the patterns; that is the
 * kind a dropped delivery shows on its webhook's summary and deliveries page. A drop that kept no
 * error, a bare `stale: <why>`, has no kind.
 */
export function errorKind(error: string | null): DeliveryErrorKind | null {
  if (error === null) return null;
  let text = error;
  if (isStale(error)) {
    const at = error.indexOf(KEPT_ERROR);
    if (at === -1) return null;
    text = error.slice(at + KEPT_ERROR.length);
  }
  return errorKinds.find(([pattern]) => pattern.test(text))?.[1] ?? "other";
}

export type Dispatcher = ReturnType<typeof createDispatcher>;

/**
 * Sends due webhook deliveries from the DB, one drain at a time: a 2xx delivers, anything else (a
 * redirect included, never followed) retries with backoff until the 30th attempt fails it. A refused
 * URL or address (`blocked_address`, `url_not_allowed`) fails on the attempt it is refused instead,
 * with no retry. A 429 retries after its `Retry-After` when it parses (see `MAX_ATTEMPTS`), clamped
 * to 5 s to 1 h, and after the backoff otherwise, and holds every other delivery of that webhook
 * pending at that moment until then (one enqueued during the hold is not held: SKY-366); a 429 on
 * the 30th attempt fails its delivery and neither retries nor holds. A held delivery spends no
 * attempt while it is held, but the held ones come due together, and each answered 429 again spends
 * an attempt and holds the rest again: the queue behind a rate-limited receiver is slowed, not
 * spared. The batch's sends race, so a delivery of that webhook sent in the same batch is held only
 * when its result lands before the 429's and the wait it set ends before the hold does; one landing
 * after keeps the wait it set. Each failed attempt logs one line; the one that gives up is prefixed
 * `warn:`. A delivery past the age cap, unless its event ends a run or closes a request, or a
 * `run.waiting` whose request has closed, is failed without its next attempt, whatever attempts it
 * has left, with a `stale:` error and a `dropped` line of its own.
 */
export function createDispatcher({
  db,
  signingKey,
  secretEncryptionKey,
  log,
  now = () => new Date(),
  random = Math.random,
  maxAgeMs = MAX_AGE_MS,
  lookup,
}: {
  db: Db;
  signingKey: string;
  /** opens the sealed secrets of `standard` and `openbot` webhooks */
  secretEncryptionKey: Buffer;
  log: (line: string) => void;
  now?: () => Date;
  random?: () => number;
  /** how old an event may be and still be sent; 6 h unless a test drives the 30-attempt give-up */
  maxAgeMs?: number;
  /** resolves a webhook's host at connect time; the system resolver unless a test stubs it */
  lookup?: LookupFn;
}) {
  const agent = guardedAgent(lookup);
  const stopping = new AbortController();
  // per `${webhookId} ${event type}`: when a give-up of that webhook and type last warned its run, and
  // the give-ups held back since; in memory only, so a restart warns afresh. Written only once the
  // transaction that decided it commits (`remember`)
  const warned = new Map<string, { at: number; held: number }>();
  let timer: NodeJS.Timeout | undefined;
  let inflight: Promise<void> | null = null;
  let again = false;

  type Due = {
    id: number;
    webhookId: (typeof webhookDeliveries.$inferSelect)["webhookId"];
    attempts: number;
    url: string;
    format: WebhookFormat;
    secret: Sealed | null;
    lastStatus: number | null;
    lastAttemptAt: string | null;
    lastError: string | null;
    agentId: AgentId;
    environmentId: EnvironmentId;
    event: typeof events.$inferSelect;
  };

  /** The body and headers of one attempt; a `standard` or `openbot` delivery's timestamp and signature are per attempt, its id and body are not. */
  function buildRequest(
    row: Due,
    id: string,
    presented: Event,
    t: number,
  ): { body: string; headers: Record<string, string> } {
    if (row.format === "sky") {
      const body = JSON.stringify(presented);
      return {
        body,
        headers: {
          "Content-Type": "application/json",
          "Sky-Event-Id": id,
          "Sky-Event-Type": presented.type,
          "Sky-Signature": signatureHeader(signingKey, body, t),
        },
      };
    }
    if (row.format === "openbot") {
      const body = JSON.stringify({ type: presented.type, data: presented });
      // one id per (event, webhook), as OpenBot may dedupe ids across routines; event and
      // webhook ids are [0-9A-Za-z_], so it is header-safe with no "." to split "<ts>.<id>.<body>" on
      const deliveryId = `${id}_${row.webhookId}`;
      return {
        body,
        headers: {
          "Content-Type": "application/json",
          "x-openbot-timestamp": String(t),
          "x-openbot-delivery-id": deliveryId,
          "x-openbot-signature": openbotSignature(
            openSecret(row),
            deliveryId,
            t,
            body,
          ),
        },
      };
    }
    const body = JSON.stringify({
      type: presented.type,
      timestamp: presented.ts,
      data: presented,
    });
    return {
      body,
      headers: {
        "Content-Type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": String(t),
        "webhook-signature": standardSignature(
          secretBytes(openSecret(row)),
          id,
          t,
          body,
        ),
      },
    };
  }

  function openSecret(row: Due): string {
    if (!row.secret) throw new Error("webhook has no secret");
    try {
      return open(
        secretEncryptionKey,
        row.secret,
        webhookSecretAad(row.webhookId),
      );
    } catch {
      // the cause could echo key material; say only what failed
      throw new Error("cannot open the webhook's secret");
    }
  }

  /** A write to `warned` that a give-up decided, applied once its transaction commits. */
  type WarnedWrite = { key: string; at: number; held: number } | null;

  /**
   * Applies a give-up's write to `warned` after its transaction committed, so a rollback leaves the
   * window as it was. Keys past their window that hold nothing back go too. One that holds a count
   * stays until its key gives up again, so that count reaches the next warning: the map is bounded by
   * webhooks times event types, and a key that never gives up again (its webhook deleted, its type
   * unsubscribed, its receiver fixed) stays for the life of the process, its count unreported.
   */
  function remember(write: WarnedWrite) {
    if (!write) return;
    // measured from now: a held give-up's write carries its key's old window start
    const t = now().getTime();
    for (const [key, entry] of warned) {
      if (t - entry.at >= WARN_WINDOW_MS && entry.held === 0)
        warned.delete(key);
    }
    warned.set(write.key, { at: write.at, held: write.held });
  }

  /**
   * Flags the webhook as failing, if it isn't already and `flag` allows, and tells the run the
   * delivery was for (a delivery can't outlive its run: the event row references it): at most once per
   * webhook and event type each `WARN_WINDOW_MS`, the give-ups held back in between counted into the
   * next warning, whose run is the only one told; a held give-up's own run gets no warning. The window
   * is kept in memory, best effort: a restart forgets it and warns at the next give-up. The warning
   * names the webhook, the event and its type, what ended the delivery when `cause` says, and what the
   * receiver answered, never its URL or secret. It is skipped for a `runner.warning` delivery: a
   * webhook subscribed to those would otherwise warn about its own warnings. Returns the write to
   * `warned` it decided on, for the caller to `remember` once its transaction commits.
   */
  function markFailing(
    tx: Tx,
    row: Due,
    status: number | null,
    error: string | null,
    at: string,
    attempts: number,
    { cause, flag = true }: { cause?: string; flag?: boolean } = {},
  ): WarnedWrite {
    if (flag) {
      tx.update(webhooks)
        .set({ failingSince: at })
        .where(
          and(eq(webhooks.id, row.webhookId), isNull(webhooks.failingSince)),
        )
        .run();
    }
    if (row.event.type === "runner.warning") return null;
    const t = now().getTime();
    const key = `${row.webhookId} ${row.event.type}`;
    const entry = warned.get(key);
    if (entry && t - entry.at < WARN_WINDOW_MS) {
      return { key, at: entry.at, held: entry.held + 1 };
    }
    const held = entry?.held ?? 0;
    const last =
      status === null ? (errorKind(error) ?? "error") : `status ${status}`;
    const why = cause ? ` (${cause})` : "";
    const more =
      held === 0
        ? ""
        : `; ${held} more of this type ${held === 1 ? "was" : "were"} given up since the last warning`;
    recordEvent(tx, row.event.runId, "runner.warning", {
      message: `webhook ${row.webhookId} gave up delivering evt_${row.event.id} (${row.event.type}) after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}${why}; last result: ${last}${more}`,
    });
    return { key, at: t, held: 0 };
  }

  /**
   * Why `row` is no longer worth sending, or null when it is: its event is past the age cap, or it is
   * a `run.waiting` whose request is no longer the open one of a waiting run (answered, withdrawn, or
   * the run moved on). An event of `NEVER_STALE` is never stale, however old.
   */
  function staleness(row: Due): { aged: boolean; reason: string } | null {
    const { event } = row;
    if (NEVER_STALE.has(event.type)) return null;
    if (now().getTime() - Date.parse(event.ts) > maxAgeMs) {
      return {
        aged: true,
        reason: `${STALE_ERROR_PREFIX} event older than ${maxAgeMs / 3_600_000}h, not sent`,
      };
    }
    if (event.type !== "run.waiting") return null;
    const { requestId } = (event.payload as { request: { requestId: string } })
      .request;
    const open = db
      .select({ id: runRequests.id })
      .from(runRequests)
      .innerJoin(runs, eq(runs.id, runRequests.runId))
      .where(
        and(
          eq(runRequests.id, requestId as RequestId),
          isNull(runRequests.decidedAt),
          eq(runs.status, "waiting"),
        ),
      )
      .get();
    return open
      ? null
      : {
          aged: false,
          reason: `${STALE_ERROR_PREFIX} request ${requestId} is closed, not sent`,
        };
  }

  /**
   * Whether `row`'s webhook delivered an event at or after `since`: of `type` when given, of any type
   * otherwise. A tie counts, as it does for the webhook's failed streak, which a delivery at that
   * moment also ends.
   */
  function deliveredSince(
    tx: Tx,
    row: Due,
    since: string,
    type?: EventType,
  ): boolean {
    return (
      tx
        .select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .innerJoin(events, eq(events.id, webhookDeliveries.eventId))
        .where(
          and(
            eq(webhookDeliveries.webhookId, row.webhookId),
            eq(webhookDeliveries.status, "delivered"),
            gte(webhookDeliveries.lastAttemptAt, since),
            type === undefined ? undefined : eq(events.type, type),
          ),
        )
        .get() !== undefined
    );
  }

  /**
   * Fails a stale row without sending it, keeping its attempts, last attempt time and the status that
   * attempt got; its error says why it went unsent, followed by `; last: ` and the attempt's own
   * error when it had one. A drop with a failed attempt behind it, whether its event aged out or its
   * request closed, is a give-up on a receiver that wasn't answering, unless the webhook has delivered
   * an event of the same type at or after that attempt: the receiver is back for that type. So the
   * rows an outage left pending drop without a give-up once a delivery of their type has gone
   * through; one of a type with no traffic since the receiver recovered still gives up, as that event
   * was lost. A closed `run.waiting` with a failed attempt behind it means the request's notification
   * never arrived, except when that attempt got a 429: the receiver answered and asked for time, so
   * that drop is no give-up. The check is `!aged && row.lastStatus === 429` and nothing more: it reads
   * the row's own last status, not when the request closed against any hold, so a row whose last
   * attempt got a 503 and then sat behind another row's webhook-wide 429 hold still gives up, and
   * flags when nothing of any type was delivered since that attempt. An aged-out drop ignores its
   * last status, a 429 included: age is checked before the request, so a request that closed during
   * a hold and is judged after 6 hours is an aged drop. A give-up on a `runner.warning` delivery
   * always flags, because no warning can be sent about it. Any other give-up warns the run, or, when
   * the warning window holds it back, counts into the next warning for its webhook and type; and it
   * sets `failing` only when the webhook has delivered nothing of any type since the row's last
   * attempt: `failing` means nothing has gone through since a give-up, as a delivery of any type
   * clears it. A give-up whose rejected type had a delivery of another type land between its last
   * attempt and its drop is therefore warned about but not flagged, and the warning, naming the event
   * and its type, is the record. A drop with no attempt behind it says nothing about the receiver.
   */
  function drop(row: Due, { aged, reason }: { aged: boolean; reason: string }) {
    let givingUp = false;
    let write: WarnedWrite = null;
    db.transaction((tx) => {
      // only a drop after a failed attempt can give up, so only then is recovery worth reading
      givingUp =
        row.attempts > 0 &&
        row.lastAttemptAt !== null &&
        !(!aged && row.lastStatus === 429) &&
        !deliveredSince(tx, row, row.lastAttemptAt, row.event.type);
      tx.update(webhookDeliveries)
        .set({
          status: "failed",
          // the reason first, so a cut to the CHECK's length falls on the kept error
          lastError: (row.lastError === null
            ? reason
            : `${reason}${KEPT_ERROR}${row.lastError}`
          ).slice(0, MAX_ERROR_LENGTH),
        })
        .where(eq(webhookDeliveries.id, row.id))
        .run();
      if (givingUp && row.lastAttemptAt !== null) {
        write = markFailing(
          tx,
          row,
          row.lastStatus,
          row.lastError,
          now().toISOString(),
          row.attempts,
          {
            cause: aged
              ? `its event aged past ${maxAgeMs / 3_600_000}h`
              : "its request closed",
            // a runner.warning give-up can't warn its run, so past the log line the flag is its
            // only record
            flag:
              row.event.type === "runner.warning" ||
              !deliveredSince(tx, row, row.lastAttemptAt),
          },
        );
      }
    });
    remember(write);
    const line = `webhook ${row.webhookId} evt_${row.event.id}: dropped after ${row.attempts}/${MAX_ATTEMPTS} attempts: ${reason}`;
    log(givingUp ? `warn: ${line}; giving up` : line);
  }

  async function attempt(row: Due): Promise<void> {
    const { event } = row;
    const id = `evt_${event.id}` as const;
    const presented = presentEvent(event, row);
    const t = Math.floor(now().getTime() / 1000);
    let status: number | null = null;
    let error: string | null = null;
    let retryAfter: number | null = null;
    try {
      // a stored webhook that predates the URL rules, and a literal IP (which never reaches the lookup)
      const refusal = refusalOf(row.url);
      if (refusal) throw new BlockedAddressError(refusal);
      const request = buildRequest(row, id, presented, t);
      const res = await fetch(row.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        redirect: "manual",
        dispatcher: agent,
        signal: AbortSignal.any([
          AbortSignal.timeout(TIMEOUT_MS),
          stopping.signal,
        ]),
      });
      status = res.status;
      if (status === 429) {
        retryAfter = retryAfterMs(res.headers.get("retry-after"), now());
      }
      await res.body?.cancel();
    } catch (err) {
      // cut off by shutdown: the attempt doesn't count, and the row resumes at the next boot
      if (stopping.signal.aborted) return;
      error = describeError(err);
    }
    const attempts = row.attempts + 1;
    const delivered = status !== null && status >= 200 && status < 300;
    // a refused URL or address is not a transient failure: fail at once rather than retry
    const refused = error === "blocked_address" || error === "url_not_allowed";
    const failed = !delivered && (refused || attempts >= MAX_ATTEMPTS);
    const nextAttemptAt =
      delivered || failed
        ? undefined
        : new Date(
            now().getTime() + (retryAfter ?? retryDelayMs(attempts, random())),
          ).toISOString();
    const holdUntil = status === 429 ? nextAttemptAt : undefined;
    const at = now().toISOString();
    let write: WarnedWrite = null;
    db.transaction((tx) => {
      tx.update(webhookDeliveries)
        .set({
          status: delivered ? "delivered" : failed ? "failed" : "pending",
          attempts,
          lastStatus: status,
          lastError: error,
          lastAttemptAt: at,
          ...(nextAttemptAt ? { nextAttemptAt } : {}),
        })
        .where(eq(webhookDeliveries.id, row.id))
        .run();
      if (delivered) {
        tx.update(webhooks)
          .set({ failingSince: null })
          .where(eq(webhooks.id, row.webhookId))
          .run();
      }
      if (failed) write = markFailing(tx, row, status, error, at, attempts);
      if (!holdUntil) return;
      tx.update(webhookDeliveries)
        .set({ nextAttemptAt: holdUntil })
        .where(
          and(
            eq(webhookDeliveries.webhookId, row.webhookId),
            eq(webhookDeliveries.status, "pending"),
            ne(webhookDeliveries.id, row.id),
            lt(webhookDeliveries.nextAttemptAt, holdUntil),
          ),
        )
        .run();
    });
    remember(write);
    if (delivered) return;
    const outcome = status === null ? error : `status ${status}`;
    const held = holdUntil ? `; webhook held until ${holdUntil}` : "";
    const line = `webhook ${row.webhookId} ${id}: attempt ${attempts}/${MAX_ATTEMPTS} failed: ${outcome}${held}`;
    log(failed ? `warn: ${line}; giving up` : line);
  }

  /** Sends one batch of due deliveries; true when the batch was full, so more may be due. */
  async function sendBatch(): Promise<boolean> {
    const due = db
      .select({
        id: webhookDeliveries.id,
        webhookId: webhookDeliveries.webhookId,
        attempts: webhookDeliveries.attempts,
        lastStatus: webhookDeliveries.lastStatus,
        lastAttemptAt: webhookDeliveries.lastAttemptAt,
        lastError: webhookDeliveries.lastError,
        url: webhooks.url,
        format: webhooks.format,
        ciphertext: webhooks.secretCiphertext,
        nonce: webhooks.secretNonce,
        keyVersion: webhooks.secretKeyVersion,
        agentId: runs.agentId,
        environmentId: agents.envId,
        event: events,
      })
      .from(webhookDeliveries)
      .innerJoin(webhooks, eq(webhookDeliveries.webhookId, webhooks.id))
      .innerJoin(events, eq(webhookDeliveries.eventId, events.id))
      .innerJoin(runs, eq(events.runId, runs.id))
      .innerJoin(agents, eq(runs.agentId, agents.id))
      .where(
        and(
          eq(webhookDeliveries.status, "pending"),
          lte(webhookDeliveries.nextAttemptAt, now().toISOString()),
        ),
      )
      .orderBy(asc(webhookDeliveries.nextAttemptAt), asc(webhookDeliveries.id))
      .limit(BATCH)
      .all();
    const rows: Due[] = due.map(
      ({ ciphertext, nonce, keyVersion, ...row }) => ({
        ...row,
        secret:
          ciphertext && nonce && keyVersion !== null
            ? { ciphertext, nonce, keyVersion }
            : null,
      }),
    );
    // judged before any send, as the batch was selected; dropped after the sends, so a delivery in
    // this batch counts as the recovery a dropped row of its type checks for. A row that can't be
    // judged is sent: left pending, it would be selected first at every tick and stall the batch
    const stale = rows.map((row) => {
      try {
        return { row, stale: staleness(row) };
      } catch (err) {
        log(
          `webhook ${row.webhookId} evt_${row.event.id}: can't judge whether it is stale, so it is sent: ${err}`,
        );
        return { row, stale: null };
      }
    });
    // every send settles before the drops and before the batch ends, so a throw can neither skip the
    // drops nor free the drain while the batch's other sends are in flight; the first throw is still
    // thrown, after both, for the drain to log and stop on
    const thrown: unknown[] = [];
    await Promise.all(
      stale
        .filter((s) => s.stale === null)
        .map((s) => attempt(s.row).catch((err: unknown) => thrown.push(err))),
    );
    // each drop is tried, so one that throws leaves the others done; it stays pending, to be judged
    // again next batch. Its error is logged here every time, as the batch rethrows only the first
    // error and a send's comes before it; when the drop's is that first one, the drain logs it again.
    // A drop that threw every time would be selected first at every tick, so each drain would stop
    // after its first batch; no input is known to make one throw like that
    for (const { row, stale: why } of stale) {
      if (!why) continue;
      try {
        drop(row, why);
      } catch (err) {
        log(
          `webhook ${row.webhookId} evt_${row.event.id}: dropping it failed: ${err}`,
        );
        thrown.push(err);
      }
    }
    if (thrown.length > 0) throw thrown[0];
    return due.length === BATCH;
  }

  /** Sends every due delivery; a call during a drain joins it and makes it look again before resolving. */
  function drain(): Promise<void> {
    if (stopping.signal.aborted) return Promise.resolve();
    if (inflight) {
      again = true;
      return inflight;
    }
    inflight = (async () => {
      try {
        do {
          again = false;
          if (await sendBatch()) again = true;
        } while (again && !stopping.signal.aborted);
      } catch (err) {
        log(`delivering webhooks failed: ${err}`);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  const nudge = () => {
    void drain();
  };

  return {
    drain,
    nudge,
    /** Drains now, then every 5 s. */
    start() {
      timer = setInterval(nudge, TICK_MS);
      timer.unref();
      nudge();
    },
    /** Stops ticking and aborts in-flight sends; resolves once the drain has written its last row. */
    stop(): Promise<void> {
      clearInterval(timer);
      stopping.abort();
      return inflight ?? Promise.resolve();
    },
  };
}
