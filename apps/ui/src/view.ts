import type { Credential, RunSummary } from "./api.js";
import {
  type AgentRow,
  ago,
  BADGE_LABEL,
  type Badge,
  badgeOf,
  countByBadge,
  type EnvironmentRow,
  isWaiting,
  localTime,
  type PendingRequest,
  type StreamEvent,
  span,
  truncate,
} from "./model.js";

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | boolean | EventListener | undefined>;

/** Builds an element from text and nodes only; nothing here parses markup, so API text can't inject any. */
export function h(tag: string, attrs: Attrs = {}, ...children: Child[]) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") el.addEventListener(name, value);
    else if (value === true) el.setAttribute(name, "");
    else el.setAttribute(name, value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child);
  }
  return el;
}

export const badge = (b: Badge) =>
  h("span", { class: `badge badge-${b}` }, BADGE_LABEL[b]);

/** A link only to an https URL, so a stray value can't become a `javascript:` link. */
function link(href: string, text: string, title?: string) {
  if (!/^https:\/\//.test(href)) return h("span", {}, text);
  return h(
    "a",
    { href, target: "_blank", rel: "noopener noreferrer", title },
    text,
  );
}

const TEXT_PREVIEW = 300;

/** The first 300 characters, with the rest behind a disclosure. */
export function expandable(text: string, max = TEXT_PREVIEW) {
  const { head, rest } = truncate(text, max);
  if (!rest) return h("span", { class: "wrap" }, head);
  return h(
    "details",
    { class: "more" },
    h("summary", {}, h("span", { class: "wrap" }, `${head}…`)),
    h("span", { class: "wrap" }, rest),
  );
}

export const approveCommand = (agentId: string, requestId: string) =>
  `sky approve ${agentId} ${requestId}`;
export const answerCommand = (agentId: string, requestId: string) =>
  `sky answer ${agentId} ${requestId} -- "<your answer>"`;

export function requestSummary(request: PendingRequest) {
  return request.kind === "approval"
    ? { tool: request.toolName, text: request.toolSummary }
    : { tool: "question", text: request.prompt };
}

/** The strip of agents waiting on a person: read-only, with the command to run. */
export function attentionStrip(rows: AgentRow[], now: number) {
  const waiting = rows.filter(isWaiting);
  const section = h("section", { class: "attention", id: "attention" });
  section.append(h("h2", {}, `Needs attention (${waiting.length})`));
  if (waiting.length === 0) {
    section.append(h("p", { class: "muted" }, "Nothing is waiting on you."));
    return section;
  }
  for (const row of waiting) {
    const run = row.run;
    if (!run) continue;
    const since = run.waitingSince ?? run.lastEventAt;
    const card = h(
      "article",
      { class: "card attention-item", "data-agent": row.id },
      h(
        "div",
        { class: "attention-head" },
        badge(badgeOf(row)),
        h("strong", {}, row.envName),
        h(
          "a",
          {
            href: `#/agent/${encodeURIComponent(row.id)}/${encodeURIComponent(run.id)}`,
          },
          row.id,
        ),
        h(
          "span",
          { class: "muted" },
          `waiting ${span(now - Date.parse(since))}`,
        ),
      ),
    );
    const request = run.pending;
    if (request) {
      const { tool, text } = requestSummary(request);
      card.append(
        h(
          "div",
          { class: "request" },
          h("code", {}, tool),
          " ",
          expandable(text),
        ),
        h(
          "div",
          { class: "command" },
          h(
            "code",
            {},
            request.kind === "approval"
              ? approveCommand(row.id, request.requestId)
              : answerCommand(row.id, request.requestId),
          ),
        ),
      );
    } else {
      card.append(h("p", { class: "muted" }, "Reading the request…"));
    }
    section.append(card);
  }
  return section;
}

const BADGE_ORDER: Badge[] = [
  "running",
  "waiting_approval",
  "waiting_answer",
  "failed",
  "stopped",
  "finished",
  "idle",
];

export function agentLine(row: AgentRow, now: number, changes?: string) {
  const run = row.run;
  return h(
    "li",
    { class: "agent", "data-agent": row.id },
    h(
      "div",
      { class: "agent-main" },
      badge(badgeOf(row)),
      h(
        "a",
        {
          class: "agent-id",
          href: `#/agent/${encodeURIComponent(row.id)}${run ? `/${encodeURIComponent(run.id)}` : ""}`,
        },
        row.id,
      ),
      h("code", { class: "branch wrap" }, row.remoteBranch ?? row.branch),
    ),
    h(
      "div",
      { class: "agent-meta muted" },
      run
        ? h(
            "span",
            { title: localTime(run.createdAt) },
            `started ${localTime(run.createdAt)} · ${ago(run.createdAt, now)}`,
          )
        : "no runs yet",
      changes
        ? link(changes, "changes ↗", "the branch's changes on GitHub")
        : null,
    ),
  );
}

export type OverviewInput = {
  envs: EnvironmentRow[];
  rows: AgentRow[];
  /** The rows the filters keep, newest first. */
  visible: AgentRow[];
  now: number;
  changes: Map<string, string>;
  denied?: boolean;
};

export function overview({
  envs,
  rows,
  visible,
  now,
  changes,
  denied,
}: OverviewInput) {
  const root = h("section", { class: "overview", id: "overview" });
  if (denied) {
    root.append(
      h("p", { class: "muted" }, "Environments: not allowed for this key"),
    );
    return root;
  }
  for (const env of envs) {
    const own = rows.filter((r) => r.envId === env.id);
    const shown = visible.filter((r) => r.envId === env.id);
    const counts = countByBadge(own);
    const countChips = BADGE_ORDER.flatMap((b) =>
      counts[b]
        ? [
            h(
              "span",
              { class: `count count-${b}` },
              `${counts[b]} ${BADGE_LABEL[b]}`,
            ),
          ]
        : [],
    );
    const list = h("ul", { class: "agents" });
    for (const row of shown) {
      list.append(
        agentLine(row, now, row.run ? changes.get(row.run.id) : undefined),
      );
    }
    root.append(
      h(
        "article",
        { class: "card env", "data-env": env.id },
        h(
          "header",
          { class: "env-head" },
          h("h3", {}, env.name),
          h(
            "span",
            { class: `env-status env-${env.status}` },
            env.health ? `${env.status} · sprite not answering` : env.status,
          ),
        ),
        h(
          "dl",
          { class: "env-facts" },
          h("dt", {}, "repo"),
          h("dd", {}, env.repo),
          h("dt", {}, "runtime"),
          h("dd", {}, env.runtime ?? "default"),
          h("dt", {}, "credential"),
          h("dd", {}, env.claudeCredential ?? "default"),
        ),
        h(
          "div",
          { class: "counts" },
          ...(countChips.length
            ? countChips
            : [h("span", { class: "muted" }, "no agents")]),
        ),
        shown.length ? list : null,
      ),
    );
  }
  if (envs.length === 0)
    root.append(h("p", { class: "muted" }, "No environments."));
  return root;
}

/** One subscription and API key per row; bars hold the share of each window used. */
export function subscriptionsPanel(credentials: Credential[]) {
  const root = h(
    "section",
    { class: "subs", id: "subs" },
    h("h2", {}, "Claude subscriptions"),
  );
  const bar = (
    label: string,
    window: { utilization: number; resetsAt: string | null } | null | undefined,
  ) => {
    const pct = window ? Math.round(window.utilization * 100) : null;
    const fill = h("div", { class: "fill" });
    // set through CSSOM: a `style` attribute would need an inline-style allowance in the CSP
    fill.style.width = `${Math.min(100, pct ?? 0)}%`;
    if (pct !== null && pct >= 90) fill.classList.add("hot");
    return h(
      "div",
      { class: "bar-row" },
      h("span", { class: "bar-label" }, label),
      h(
        "div",
        {
          class: "bar",
          role: "progressbar",
          "aria-label": `${label} use`,
          "aria-valuemin": "0",
          "aria-valuemax": "100",
          "aria-valuenow": String(pct ?? 0),
        },
        fill,
      ),
      h(
        "span",
        { class: "bar-value" },
        pct === null ? "unknown" : `${pct}%`,
        window?.resetsAt ? ` · resets ${localTime(window.resetsAt)}` : "",
      ),
    );
  };
  for (const c of credentials) {
    const card = h(
      "article",
      { class: "card cred", "data-credential": c.name },
      h("h3", {}, c.name),
    );
    if (c.kind === "subscription") {
      card.append(
        bar("5 h", c.usage?.fiveHour),
        bar("7 d", c.usage?.sevenDay),
        h(
          "p",
          { class: "muted" },
          `weight ${c.weight ?? 1} · ${c.runsToday} runs today`,
          c.limitedUntil ? ` · limited until ${localTime(c.limitedUntil)}` : "",
        ),
      );
    } else {
      card.append(
        h(
          "p",
          {},
          c.outOfCredit
            ? h("span", { class: "badge badge-failed" }, "out of credit")
            : "API key · has credit",
        ),
        h("p", { class: "muted" }, `${c.runsToday} runs today`),
      );
    }
    root.append(card);
  }
  if (credentials.length === 0)
    root.append(h("p", { class: "muted" }, "No credentials."));
  return root;
}

export const OUTPUT_MAX = 4_000;

/** The one line a tool call shows collapsed: its name, and its command or path. */
export function toolLine(toolName: string, input: string) {
  let detail = "";
  try {
    const parsed = JSON.parse(input) as Record<string, unknown>;
    for (const field of [
      "command",
      "file_path",
      "path",
      "pattern",
      "url",
      "query",
      "description",
    ]) {
      const v = parsed[field];
      if (typeof v === "string" && v) {
        detail = v;
        break;
      }
    }
  } catch {
    detail = input;
  }
  if (!detail) detail = input;
  return { toolName, detail: detail.replace(/\s+/g, " ").slice(0, 200) };
}

export function limitedOutput(text: string) {
  const { head, rest } = truncate(text, OUTPUT_MAX);
  return rest ? `${head}\n… ${rest.length} more characters not shown` : head;
}

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;

/** A run's live feed: messages as text, tool calls as one collapsed line each. */
export class RunFeed {
  readonly el = h("div", { class: "feed", "aria-live": "off" });
  follow = true;
  summary: string | null = null;
  ended = false;
  prUrl: string | null = null;
  private tools = new Map<string, HTMLElement>();
  private seen = new Set<string>();

  add(event: StreamEvent) {
    if (this.seen.has(event.id)) return;
    this.seen.add(event.id);
    const p = event.payload as Record<string, string | undefined> & {
      request?: PendingRequest;
    };
    switch (event.type) {
      case "claude.Message":
        this.push(h("p", { class: "msg wrap" }, p.text ?? ""));
        break;
      case "claude.PreToolUse": {
        const line = toolLine(p.toolName ?? "tool", p.input ?? "");
        const body = h("pre", { class: "output" }, "running…");
        const details = h(
          "details",
          { class: "tool" },
          h(
            "summary",
            {},
            h("code", { class: "tool-name" }, line.toolName),
            " ",
            h("span", { class: "wrap" }, line.detail),
          ),
          body,
        );
        if (p.toolUseId) this.tools.set(p.toolUseId, details);
        this.push(details);
        break;
      }
      case "claude.PostToolUse":
      case "claude.PostToolUseFailure": {
        const failed = event.type === "claude.PostToolUseFailure";
        const text = (failed ? p.error : p.output) ?? "";
        if (!failed) this.prUrl ??= PR_URL.exec(text)?.[0] ?? null;
        const details = p.toolUseId ? this.tools.get(p.toolUseId) : undefined;
        const out = h("pre", { class: "output" }, limitedOutput(text));
        if (details) {
          details.querySelector("pre")?.replaceWith(out);
          if (failed) details.classList.add("failed");
        } else {
          this.push(
            h(
              "details",
              { class: failed ? "tool failed" : "tool" },
              h(
                "summary",
                {},
                h("code", { class: "tool-name" }, p.toolName ?? "tool"),
              ),
              out,
            ),
          );
        }
        break;
      }
      case "run.waiting": {
        const request = p.request;
        if (!request) break;
        const { tool, text } = requestSummary(request);
        this.push(
          h(
            "div",
            { class: "note note-wait" },
            h(
              "strong",
              {},
              request.kind === "approval"
                ? "Waiting for approval: "
                : "Waiting for an answer: ",
            ),
            h("code", {}, tool),
            " ",
            expandable(text),
          ),
        );
        break;
      }
      case "run.resumed":
        this.push(
          h(
            "div",
            { class: "note note-ok" },
            `Request ${p.decision ?? "decided"}`,
          ),
        );
        break;
      case "run.withdrawn":
        this.push(
          h(
            "div",
            { class: "note note-warn" },
            `Request withdrawn (${p.reason ?? "no reason"})`,
          ),
        );
        break;
      case "runner.warning":
        this.push(
          h(
            "div",
            { class: "note note-warn" },
            h("strong", {}, "Warning: "),
            p.message ?? "",
          ),
        );
        break;
      case "claude.Notification":
        this.push(h("div", { class: "note" }, p.message ?? ""));
        break;
      case "run.finished": {
        this.ended = true;
        this.summary = p.summary ?? "";
        this.push(
          h(
            "section",
            { class: "note note-ok summary" },
            h("h3", {}, "Summary"),
            h("p", { class: "msg wrap" }, this.summary),
          ),
        );
        break;
      }
      case "run.failed":
        this.ended = true;
        this.push(
          h(
            "div",
            { class: "note note-fail" },
            h("strong", {}, "Run failed: "),
            p.error ?? "",
          ),
        );
        break;
      case "run.stopped":
        this.ended = true;
        this.push(h("div", { class: "note note-warn" }, "Run stopped"));
        break;
    }
  }

  private push(node: Node) {
    this.el.append(node);
    if (this.follow) this.scrollToEnd();
  }

  scrollToEnd() {
    const last = this.el.lastElementChild;
    if (last && "scrollIntoView" in last) {
      (last as HTMLElement).scrollIntoView({ block: "end" });
    }
  }
}

export function runHeader(run: RunSummary, pr: string | null) {
  const ended =
    run.status === "finished" ||
    run.status === "failed" ||
    run.status === "stopped";
  const usage = run.usage;
  const fact = (k: string, v: Child) => [h("dt", {}, k), h("dd", {}, v)];
  return h(
    "dl",
    { class: "run-facts" },
    ...fact(
      "state",
      h(
        "span",
        {
          class: `badge badge-${run.status === "waiting" ? "waiting_approval" : run.status === "starting" || run.status === "queued" ? "running" : run.status}`,
        },
        run.status,
      ),
    ),
    ...fact("credential", run.claudeCredential ?? "default"),
    ...fact("started", localTime(run.createdAt)),
    ...fact(
      "duration",
      usage ? span(usage.durationMs) : ended ? "unknown" : "running",
    ),
    ...fact("cost", usage ? `$${usage.costUsd.toFixed(2)}` : "n/a"),
    ...fact("turns", usage ? String(usage.turns) : "n/a"),
    ...(pr
      ? fact("pull request", link(pr, pr.replace("https://github.com/", "")))
      : []),
  );
}
