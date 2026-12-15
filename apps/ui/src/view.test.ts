// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentState, type BuildingItem, githubHrefOf } from "@sky/shared";
import { expect, test, vi } from "vitest";
import type { AgentRow, AgentRun, EnvironmentRow } from "./model.js";
import { overview } from "./overview.js";
import { patch } from "./patch.js";
import type { Credential } from "./subscriptions.js";
import {
  type BuildingPanel,
  type EnvView,
  environmentsView,
  h,
  icon,
  isGithubUrl,
  loginView,
  safeId,
  shell,
  subscriptionsView,
} from "./view.js";

const NOW = new Date(2026, 11, 6, 10, 44, 12).getTime();
const MIN = 60_000;
const ago = (min: number) => new Date(NOW - min * MIN).toISOString();

const env = (name: string, owner: string | null = null): EnvironmentRow => ({
  id: `env_${name}`,
  name,
  status: "ready",
  owner,
  createdAt: ago(9e5),
});

function render(
  envs: EnvironmentRow[],
  agents: AgentRow[],
  offline = false,
  more: Partial<EnvView> = {},
) {
  const view = overview(envs, agents, [], {
    now: NOW,
    offlineAt: offline ? NOW : undefined,
  });
  return environmentsView({
    overview: view,
    now: NOW,
    offline,
    copy: () => "idle",
    hint: "",
    onCopy: () => {},
    filter: null,
    onFilter: () => {},
    creds: [],
    control: null,
    onOpenControl: () => {},
    onCloseControl: () => {},
    onPick: () => {},
    onPoolKeys: () => {},
    onRetryControl: () => {},
    building: new Map(),
    countOf: (e) => e.buildingCount ?? 0,
    onToggleBuilding: () => {},
    onCheckBuilding: () => {},
    ...more,
  });
}

const waiting: AgentRow = {
  id: "agt_a",
  envId: "env_a",
  archivedAt: null,
  run: {
    id: "run_a",
    status: "waiting",
    state: "waiting_approval",
    createdAt: ago(90),
    lastEventAt: ago(42),
    endedAt: null,
  },
};

test("a blocked row has its name, PM, state with an icon, how long, a lane and one Copy message button", () => {
  const page = render([env("a", "Pia")], [waiting]);
  const row = page.querySelector('[data-env="env_a"]');
  expect(row?.querySelector(".env")?.textContent).toBe("a");
  expect(row?.querySelector(".pm")?.textContent).toBe("Pia");
  expect(row?.querySelector(".st b")?.textContent).toBe("Waiting on approval");
  expect(row?.querySelector(".st svg")).not.toBeNull();
  expect(row?.querySelector(".for")?.textContent).toBe("42 min");
  expect(row?.querySelector(".lane")).not.toBeNull();
  expect(
    [...(row?.querySelectorAll(".act button") ?? [])].map((b) => b.textContent),
  ).toEqual(["Copy message"]);
  // the message is not on the page until the clipboard refuses
  expect(page.querySelector(".msg")).toBeNull();
});

test("a PM that is not set reads Not set; running rows carry no button; the group labels carry no count, the pills do", () => {
  const running: AgentRow = {
    ...waiting,
    envId: "env_r",
    id: "agt_r",
    run: {
      ...(waiting.run as NonNullable<AgentRow["run"]>),
      state: "running",
      status: "running",
      lastEventAt: ago(1),
    },
  };
  const page = render([env("r"), env("i1"), env("i2")], [running]);
  const row = page.querySelector('[data-env="env_r"]');
  expect(row?.querySelector(".pm")?.textContent).toBe("Not set");
  expect(row?.querySelector(".act button")).toBeNull();
  const labels = [...page.querySelectorAll(".gl")].map((g) => g.textContent);
  expect(labels).toEqual(["Running", "Idle"]);
  expect(page.querySelector(".names")?.textContent).toBe("i1i2");
});

const running = (envId: string): AgentRow => ({
  ...waiting,
  envId,
  id: `agt_${envId}`,
  run: {
    ...(waiting.run as NonNullable<AgentRow["run"]>),
    state: "running",
    status: "running",
    lastEventAt: ago(1),
  },
});

const pill = (page: HTMLElement, name: string) =>
  page.querySelector<HTMLButtonElement>(`[data-key="pill-${name}"]`);

test("the pill strip counts Blocked, Running and Idle as toggles none of which is pressed, Blocked in ink while any is blocked", () => {
  const page = render(
    [env("a"), env("r"), env("i1"), env("i2")],
    [waiting, running("env_r")],
  );
  const strip = [...page.querySelectorAll(".strip .pill")];
  expect(strip.map((p) => p.textContent)).toEqual([
    "Blocked1",
    "Running1",
    "Idle2",
  ]);
  for (const p of strip) expect(p.getAttribute("aria-pressed")).toBe("false");
  expect(pill(page, "blocked")?.className).toBe("pill hot");
  expect(pill(page, "running")?.className).toBe("pill");
  // with nothing filtered, every group shows
  expect(page.querySelector('[data-env="env_a"]')).not.toBeNull();
  expect(page.querySelector('[data-env="env_r"]')).not.toBeNull();
  expect(page.querySelector(".names")).not.toBeNull();
});

test("Blocked at zero is a tint pill and can't be pressed", () => {
  const page = render([env("r")], [running("env_r")]);
  expect(pill(page, "blocked")?.className).toBe("pill");
  expect(pill(page, "blocked")?.textContent).toBe("Blocked0");
  expect(pill(page, "blocked")?.disabled).toBe(true);
});

test("a pressed pill shows its group alone, and pressing a pill asks for its group", () => {
  const envs = [env("a"), env("r"), env("i1")];
  const agents = [waiting, running("env_r")];
  const asked: string[] = [];
  const page = render(envs, agents, false, { onFilter: (f) => asked.push(f) });
  pill(page, "running")?.click();
  expect(asked).toEqual(["running"]);

  const onlyBlocked = render(envs, agents, false, { filter: "blocked" });
  expect(pill(onlyBlocked, "blocked")?.getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(onlyBlocked.querySelector('[data-env="env_a"]')).not.toBeNull();
  expect(onlyBlocked.querySelector('[data-env="env_r"]')).toBeNull();
  expect(onlyBlocked.querySelector(".names")).toBeNull();

  const onlyRunning = render(envs, agents, false, { filter: "running" });
  expect(onlyRunning.querySelector('[data-env="env_a"]')).toBeNull();
  expect(onlyRunning.querySelector('[data-env="env_r"]')).not.toBeNull();

  const onlyIdle = render(envs, agents, false, { filter: "idle" });
  expect(onlyIdle.querySelector('[role="table"]')).toBeNull();
  expect(onlyIdle.querySelector(".names")?.textContent).toBe("i1");
});

test("the lane has hour ticks, a Now line, and bars placed by the four-hour window", () => {
  const page = render([env("a")], [waiting]);
  const lane = page.querySelector('[data-env="env_a"] .lane') as HTMLElement;
  const bars = [...lane.querySelectorAll<HTMLElement>(".b")];
  expect(bars.map((b) => b.className)).toEqual(["b run", "b wait"]);
  // 90 minutes ago of 240 is 62.5% in, and the wait starts 42 minutes ago, at 82.5%
  expect(bars[0]?.style.left).toBe("62.50%");
  expect(bars[1]?.style.left).toBe("82.50%");
  expect(lane.querySelector(".now")).not.toBeNull();
  expect(lane.querySelectorAll(".tick").length).toBe(4);
  const axis = page.querySelector(".cols .axis");
  expect(
    [...(axis?.querySelectorAll("i") ?? [])].map((s) => s.textContent),
  ).toEqual(["07:00", "08:00", "09:00", "10:00", "Now"]);
  // the phone's narrower axis leaves out an hour too close to Now to read beside it
  expect(
    [...page.querySelectorAll(".axis-m i")].map((s) => s.textContent),
  ).toEqual(["07:00", "08:00", "09:00", "Now"]);
});

test("offline, the Now line is dashed and the axis ends on the time", () => {
  const page = render([env("a")], [waiting], true);
  expect(page.querySelector(".now")?.className).toBe("now off");
  expect(page.querySelector(".axis .n")?.textContent).toBe("10:44");
});

test("there is no legend: the lanes carry no key", () => {
  expect(render([env("a")], [waiting]).querySelector(".lg")).toBeNull();
});

test("API text is never parsed as markup", () => {
  const name = "<img src=x onerror=alert(1)>";
  const page = render(
    [env(name, "<b>Pia</b>")],
    [{ ...waiting, envId: `env_${name}` }],
  );
  expect(page.querySelector("img")).toBeNull();
  expect(page.querySelector(".env")?.textContent).toBe(name);
  expect(page.querySelector(".pm")?.textContent).toBe("<b>Pia</b>");
});

test("h sets text, attributes and listeners, and skips empty children", () => {
  let clicked = 0;
  const el = h(
    "button",
    { type: "button", title: "go", click: () => clicked++ },
    "Go",
    null,
    false,
  );
  el.click();
  expect(el.textContent).toBe("Go");
  expect(el.getAttribute("title")).toBe("go");
  expect(clicked).toBe(1);
});

const sub = (name: string, over: Partial<Credential> = {}): Credential => ({
  name,
  kind: "subscription",
  email: null,
  limitedUntil: null,
  outOfCredit: false,
  position: null,
  usage: null,
  ...over,
});
const apiKey = (name: string, over: Partial<Credential> = {}) =>
  sub(name, { kind: "api-key", ...over });
const win = (utilization: number, minutes: number | null = 60) => ({
  utilization,
  resetsAt:
    minutes === null ? null : new Date(NOW + minutes * MIN).toISOString(),
});

function subs(
  rows: Credential[],
  more: Partial<Parameters<typeof subscriptionsView>[0]> = {},
) {
  return subscriptionsView({
    rows,
    exhaustFirst: true,
    now: NOW,
    open: new Set(),
    onToggleRow: () => {},
    rowFeedback: null,
    switchFeedback: { kind: "none" },
    onToggle: () => {},
    onUndo: () => {},
    onRetry: () => {},
    onRetrySwitch: () => {},
    ...more,
  });
}

test("each row has a handle named with its name and its place in the one list, and nothing shows a weight, a rank word or a stepper", () => {
  const page = subs([
    sub("default (hi@)"),
    sub("google", { provider: "gemini", email: "salasjustin@gmail.com" }),
    apiKey("api-key"),
    apiKey("api-key:work", { email: "justin@better.giving" }),
  ]);
  expect(
    [...page.querySelectorAll(".grip")].map((g) =>
      g.getAttribute("aria-label"),
    ),
  ).toEqual([
    "Move default (hi@), position 1 of 4",
    "Move salasjustin@gmail.com, position 2 of 4",
    "Move API key, position 3 of 4",
    "Move API key justin@better.giving, position 4 of 4",
  ]);
  const text = page.textContent ?? "";
  for (const gone of ["Weight", "1st", "2nd", "Last", "Use first", "Cancel"])
    expect(text).not.toContain(gone);
  expect(page.querySelector(".step, .sv")).toBeNull();
});

test("every account is one row of one list: no provider group, no API keys section, no column header, no rule", () => {
  const page = subs([
    sub("a"),
    sub("google", { provider: "gemini" }),
    apiKey("api-key"),
  ]);
  expect(page.querySelectorAll(".slist")).toHaveLength(1);
  expect(page.querySelectorAll(".srow")).toHaveLength(3);
  expect(page.querySelector(".grp, h2, .scols")).toBeNull();
  const text = page.textContent ?? "";
  for (const gone of [
    "Used only when every subscription is out",
    "Runs Claude Code",
    "5-hour use",
    "Account",
    "Available",
    "Used until it's limited",
  ])
    expect(text).not.toContain(gone);
  expect(css).not.toMatch(/\.srow \{[^}]*border/);
  expect(css).not.toMatch(/\.sgrid\.scols|\.scols \{/);
});

test("a row is named by its account's email, else by its name, and an API key carries its tag", () => {
  const page = subs([
    sub("default", { email: "justin@better.giving" }),
    sub("proton"),
    apiKey("api-key", { email: "hi@justinsalas.dev" }),
    apiKey("api-key:backup"),
  ]);
  const name = (n: string) =>
    page.querySelector(`[data-name="${n}"] .nm`)?.textContent;
  expect(name("default")).toBe("justin@better.giving");
  expect(name("proton")).toBe("proton");
  // a key with no email shows its own name beside the tag, never API key twice
  expect(name("api-key")).toBe("hi@justinsalas.devAPI key");
  expect(name("api-key:backup")).toBe("backupAPI key");
  expect(page.querySelectorAll(".tag:not(.c)")).toHaveLength(2);
});

test("each row carries its provider's own mark at 16px, named Claude or Gemini", () => {
  const page = subs([
    sub("a"),
    sub("google", { provider: "gemini" }),
    apiKey("gemini-api-key", { provider: "gemini" }),
  ]);
  const mark = (n: string) =>
    page.querySelector<HTMLImageElement>(`[data-name="${n}"] .shd > img`);
  expect(mark("a")?.getAttribute("src")).toBe("/ui/claude.svg");
  expect(mark("a")?.getAttribute("alt")).toBe("Claude");
  expect(mark("a")?.getAttribute("width")).toBe("16");
  expect(mark("google")?.getAttribute("src")).toBe("/ui/gemini.svg");
  expect(mark("google")?.getAttribute("alt")).toBe("Gemini");
  expect(mark("gemini-api-key")?.getAttribute("alt")).toBe("Gemini");
});

test("the gateway row has its name, Vercel triangle and holders, but no meter or dashed track", () => {
  const page = subs([
    sub("default"),
    sub("personal"),
    sub("work"),
    apiKey("ai-gateway", {
      provider: "gateway",
      environments: [
        { id: "env_codex_one", name: "codex-one" },
        { id: "env_codex_two", name: "codex-two" },
      ],
    }),
    apiKey("api-key"),
    apiKey("api-key:backup"),
  ]);
  const row = page.querySelector('[data-name="ai-gateway"]');
  expect(row?.querySelector(".nm")?.textContent).toBe(
    "Vercel AI GatewayAPI key",
  );
  const mark = row?.querySelector(".shd > svg");
  expect(mark?.getAttribute("aria-label")).toBe("Vercel");
  expect(mark?.getAttribute("width")).toBe("16");
  expect(mark?.querySelector("path")?.getAttribute("fill")).toBe(
    "currentColor",
  );
  expect(row?.querySelector(".meter, .dash, .sum, .use.none")).toBeNull();
  console.info(`gateway page text: ${JSON.stringify(page.textContent)}`);
});

test("a row is an accordion, closed by default: a real button with aria-expanded and aria-controls, apart from the handle", () => {
  const toggled: string[] = [];
  const page = subs([sub("a"), sub("b")], {
    onToggleRow: (name) => toggled.push(name),
  });
  const button = page.querySelector<HTMLButtonElement>(
    '[data-name="a"] button.acc',
  );
  expect(button?.tagName).toBe("BUTTON");
  expect(button?.getAttribute("aria-expanded")).toBe("false");
  const body = page.querySelector('[data-name="a"] .sbody');
  expect(body?.id).toBeTruthy();
  expect(button?.getAttribute("aria-controls")).toBe(body?.id);
  expect(
    page.querySelector('[data-name="a"]')?.classList.contains("open"),
  ).toBe(false);
  // the handle is its own button, outside the toggle
  const grip = page.querySelector('[data-name="a"] .grip');
  expect(button?.contains(grip)).toBe(false);
  button?.click();
  expect(toggled).toEqual(["a"]);
});

test("ids built from account names stay valid for a name with a space or other characters an id can't hold, and no two names share one", () => {
  const names = ["default (hi@)", "api-key:work", "a b", "a_b", "a_20_b"];
  const page = subs(
    names.map((n, i) =>
      sub(n, {
        limitedUntil: new Date(NOW + (i + 5) * MIN).toISOString(),
        usage: { fiveHour: win(1, 600), sevenDay: win(0.2, 6000) },
      }),
    ),
  );
  const ids = [...page.querySelectorAll("[id]")].map((el) => el.id);
  for (const id of ids) expect(id).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
  expect(new Set(ids).size).toBe(ids.length);
  // every reference resolves to exactly one element
  for (const attr of ["aria-controls", "aria-labelledby", "aria-describedby"])
    for (const el of page.querySelectorAll(`[${attr}]`)) {
      const target = el.getAttribute(attr) ?? "";
      expect(target).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
      expect(page.querySelectorAll(`[id="${target}"]`)).toHaveLength(1);
    }
  expect(safeId("acc", "default (hi@)")).toBe("acc-default_20__28_hi_40__29_");
});

test("with every row open, ids from names outside ASCII stay valid and distinct, and each open body is the one its toggle controls", () => {
  const names = ["é😀", "_e9_", "a b", "a_20_b", "default (hi@)"];
  const page = subs(
    names.map((n, i) =>
      sub(n, {
        limitedUntil: new Date(NOW + (i + 5) * MIN).toISOString(),
        usage: { fiveHour: win(1, 600), sevenDay: win(0.2, 6000) },
      }),
    ),
    { open: new Set(names) },
  );
  const ids = [...page.querySelectorAll("[id]")].map((el) => el.id);
  for (const id of ids) expect(id).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
  expect(new Set(ids).size).toBe(ids.length);
  for (const attr of ["aria-controls", "aria-labelledby", "aria-describedby"])
    for (const el of page.querySelectorAll(`[${attr}]`))
      expect(
        page.querySelectorAll(`[id="${el.getAttribute(attr)}"]`),
      ).toHaveLength(1);
  for (const name of names) {
    const row = [...page.querySelectorAll<HTMLElement>("[data-name]")].find(
      (r) => r.dataset.name === name,
    );
    const body = row?.querySelector(".sbody");
    expect(body?.id).toBeTruthy();
    const toggle = row?.querySelector("button.acc");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(toggle?.getAttribute("aria-controls")).toBe(body?.id);
  }
  // one escape per code point: the emoji is one, not two halves of a pair
  expect(safeId("acc", "é😀")).toBe("acc-_e9__1f600_");
});

test("an open row says so, and its summary leaves with the stylesheet's closed-and-open rule", () => {
  const page = subs(
    [sub("a", { usage: { fiveHour: win(0.5), sevenDay: win(0.2) } })],
    {
      open: new Set(["a"]),
    },
  );
  expect(
    page
      .querySelector('[data-name="a"] button.acc')
      ?.getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    page.querySelector('[data-name="a"]')?.classList.contains("open"),
  ).toBe(true);
  // the summary is hidden once the row is open, and the details are shown
  expect(css).toMatch(/\.srow\.open \.sumw \{[^}]*visibility: hidden/);
  expect(css).toMatch(/\.srow\.open \.sbody \{[^}]*visibility: visible/);
  expect(css).toMatch(/\.sbody \{[^}]*visibility: hidden/);
});

test("a row asks for nothing it can't show: an API key with no renewal day, no environment and no switch is no accordion", () => {
  const page = subs([
    sub("a"),
    apiKey("api-key:one"),
    apiKey("api-key:two", { renewalDay: 9 }),
  ]);
  expect(page.querySelector('[data-name="api-key:one"] button.acc')).toBeNull();
  expect(page.querySelector('[data-name="api-key:one"] .sbody')).toBeNull();
  expect(
    page.querySelector('[data-name="api-key:two"] button.acc'),
  ).not.toBeNull();
});

test("a closed row's summary is one short bar per window, coloured by the share left, with no text, and its name says the windows and what is left", () => {
  const page = subs([
    sub("a", {
      usage: { fiveHour: win(1), sevenDay: win(0.88), daily: win(0.2) },
    }),
  ]);
  const summary = page.querySelector('[data-name="a"] .sum');
  expect(summary?.getAttribute("role")).toBe("img");
  expect(summary?.getAttribute("aria-label")).toBe(
    "5-hour 0% left, 7-day 12% left, Daily 80% left",
  );
  expect(summary?.textContent).toBe("");
  const bars = [...(summary?.querySelectorAll(".sb") ?? [])];
  expect(bars.map((b) => b.className)).toEqual(["sb low", "sb low", "sb full"]);
  expect(
    bars.map((b) => b.querySelector<HTMLElement>("i")?.style.width),
  ).toEqual(["0%", "12%", "80%"]);
});

test("a summary bar is red under 20 left, orange to 79, green from 80, each tone with its own colour", () => {
  const page = subs([
    sub("a", { usage: { fiveHour: win(0.81), sevenDay: win(0.8) } }),
    sub("b", { usage: { fiveHour: win(0.21), sevenDay: win(0.2) } }),
  ]);
  const tones = (n: string) =>
    [...page.querySelectorAll(`[data-name="${n}"] .sum .sb`)].map(
      (b) => b.className,
    );
  expect(tones("a")).toEqual(["sb low", "sb mid"]);
  expect(tones("b")).toEqual(["sb mid", "sb full"]);
  for (const [tone, color] of [
    ["low", "fail"],
    ["mid", "wait"],
    ["full", "ok"],
  ])
    expect(css).toMatch(
      new RegExp(
        `\\.sb\\.${tone} i \\{[^}]*background: var\\(--color-${color}\\);[^}]*inset 0 0 0 1px var\\(--color-${color}-text\\)`,
      ),
    );
});

test("a row with no usage data shows the empty dashed track in its summary and its details, named Usage not reported", () => {
  const page = subs([sub("google", { provider: "gemini" })], {
    open: new Set(["google"]),
  });
  expect(
    page.querySelector('[data-name="google"] .sum')?.getAttribute("aria-label"),
  ).toBe("Usage not reported");
  expect(
    page.querySelector('[data-name="google"] .sum .sb.none'),
  ).not.toBeNull();
  const track = page.querySelector('[data-name="google"] .use.none');
  expect(track?.getAttribute("role")).toBe("img");
  expect(track?.getAttribute("aria-label")).toBe("Usage not reported");
  expect(track?.getAttribute("title")).toBe("Usage not reported");
  expect(track?.textContent).toBe("");
  expect(page.querySelector('[role="meter"]')).toBeNull();
});

test("an API key has no windows to summarise", () => {
  const page = subs([apiKey("api-key", { renewalDay: 3 })]);
  expect(page.querySelector(".sum, .sumw")).toBeNull();
});

test("the switch sits on the top row only, inside its details, as a labelled switch that says whether it is on", () => {
  const on = subs([sub("a"), sub("b"), apiKey("api-key")]);
  const switches = on.querySelectorAll('[role="switch"]');
  expect(switches).toHaveLength(1);
  const top = on.querySelector('[data-name="a"] [role="switch"]');
  expect(top?.getAttribute("aria-checked")).toBe("true");
  expect(top?.closest(".sbody")).not.toBeNull();
  expect(top?.textContent).toBe("Use up before the others");
  expect(on.querySelector(".sx")).toBeNull();
  expect(
    subs([sub("a")], { exhaustFirst: false })
      .querySelector('[role="switch"]')
      ?.getAttribute("aria-checked"),
  ).toBe("false");
});

test("a meter reads its label, when it resets, the share left and a bar drawn by a clip, with the exact time on a tooltip", () => {
  const page = subs([
    sub("a", {
      usage: {
        fiveHour: win(0.74, 72),
        sevenDay: win(0.38, 5 * 24 * 60 + 3 * 60 + 10),
      },
    }),
  ]);
  const five = page.querySelector(".use.m5");
  expect(five?.querySelector(".lab")?.textContent).toBe("5-hour");
  expect(five?.querySelector(".left .lt")?.textContent).toBe(
    "Resets in 1h 12m",
  );
  // a time later today reads as the clock alone
  const at = new Date(NOW + 72 * MIN);
  expect(five?.querySelector(".left .tip")?.textContent).toBe(
    `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`,
  );
  expect(five?.querySelector(".left")?.getAttribute("tabindex")).toBe("0");
  expect(five?.querySelector(".pc")?.textContent).toBe("26% left");
  const fill = five?.querySelector<HTMLElement>(".meter i");
  expect(fill?.style.getPropertyValue("clip-path")).toBe(
    "inset(0 74% 0 0 round 4px)",
  );
  const meter = five?.querySelector('[role="meter"]');
  expect(meter?.getAttribute("aria-valuenow")).toBe("26");
  expect(meter?.getAttribute("aria-label")).toBe("5-hour left");
  expect(page.querySelector(".use.m7 .left .lt")?.textContent).toBe(
    "Resets in 5d 3h",
  );
  // a later day names the day and the clock
  expect(page.querySelector(".use.m7 .left .tip")?.textContent).toMatch(
    /^\w{3} \d{1,2} \w{3} \d{2}:\d{2}$/,
  );
});

test("a meter is coloured by the share left: red under 20, orange to 79, green from 80, and only the bar takes it", () => {
  const page = subs([
    sub("a", { usage: { fiveHour: win(1), sevenDay: win(0.81) } }),
    sub("b", { usage: { fiveHour: win(0.8), sevenDay: win(0.2) } }),
  ]);
  const fills = (n: string) =>
    [...page.querySelectorAll(`[data-name="${n}"] .meter i`)].map(
      (i) => i.className,
    );
  expect(fills("a")).toEqual(["low", "low"]);
  expect(fills("b")).toEqual(["mid", "full"]);
  // the headline and the percent keep ink and ink-2
  expect(
    page.querySelector(
      ".left.low, .left.mid, .left.full, .pc.low, .pc.mid, .pc.full",
    ),
  ).toBeNull();
  for (const [tone, color] of [
    ["low", "fail"],
    ["mid", "wait"],
    ["full", "ok"],
  ])
    expect(css).toMatch(
      new RegExp(
        `\\.meter i\\.${tone} \\{[^}]*background: var\\(--color-${color}\\);[^}]*inset 0 0 0 1px var\\(--color-${color}-text\\)`,
      ),
    );
});

test("a meter at 79 left is still orange", () => {
  const page = subs([
    sub("a", { usage: { fiveHour: win(0.21), sevenDay: win(0.81) } }),
  ]);
  expect(page.querySelector(".use.m5 .meter i")?.className).toBe("mid");
  expect(page.querySelector(".use.m7 .meter i")?.className).toBe("low");
});

test("a window whose reset has passed shows no time and a full bar", () => {
  const page = subs([
    sub("a", { usage: { fiveHour: win(0.9, -5), sevenDay: win(0.1) } }),
  ]);
  const five = page.querySelector(".use.m5");
  expect(five?.querySelector(".left")?.textContent).toBe("");
  expect(five?.querySelector(".pc")?.textContent).toBe("100% left");
  expect(five?.querySelector(".meter i")?.className).toBe("full");
});

test("a window whose reset has passed fills its summary bar and reads 100% left", () => {
  const page = subs([
    sub("a", { usage: { fiveHour: win(1, -5), sevenDay: win(0.5) } }),
  ]);
  const summary = page.querySelector('[data-name="a"] .sum');
  expect(summary?.getAttribute("aria-label")).toBe(
    "5-hour 100% left, 7-day 50% left",
  );
  const bars = [...(summary?.querySelectorAll(".sb") ?? [])];
  expect(bars.map((b) => b.className)).toEqual(["sb full", "sb mid"]);
  expect(
    bars.map((b) => b.querySelector<HTMLElement>("i")?.style.width),
  ).toEqual(["100%", "50%"]);
});

test("a utilization outside 0 to 1 is clamped in the meter and the summary bar", () => {
  const page = subs([
    sub("a", { usage: { fiveHour: win(1.4), sevenDay: win(-0.2) } }),
  ]);
  const meter = (sel: string) => page.querySelector(`${sel} [role="meter"]`);
  const clip = (sel: string) =>
    page
      .querySelector<HTMLElement>(`${sel} .meter i`)
      ?.style.getPropertyValue("clip-path");
  expect(meter(".use.m5")?.getAttribute("aria-valuenow")).toBe("0");
  expect(clip(".use.m5")).toBe("inset(0 100% 0 0 round 4px)");
  expect(meter(".use.m7")?.getAttribute("aria-valuenow")).toBe("100");
  expect(clip(".use.m7")).toBe("inset(0 0% 0 0 round 4px)");
  expect(
    [...page.querySelectorAll('[data-name="a"] .sum .sb i')].map(
      (i) => (i as HTMLElement).style.width,
    ),
  ).toEqual(["0%", "100%"]);
});

test("a limited account shows Limited with its glyph, and Back in only when the limit lifts at none of the resets shown", () => {
  const until = NOW + 42 * MIN;
  const lifts = (shown: number) =>
    subs([
      sub("work", {
        limitedUntil: new Date(until).toISOString(),
        usage: { fiveHour: win(1, shown), sevenDay: win(0.4, 4 * 24 * 60) },
      }),
    ]);
  const same = lifts(42).querySelector('[data-name="work"] .stt');
  expect(same?.className).toContain("wait");
  expect(same?.querySelector("b")?.textContent).toBe("Limited");
  expect(same?.querySelector("svg")).not.toBeNull();
  expect(same?.querySelector(".rem")).toBeNull();
  const apart = lifts(300).querySelector('[data-name="work"] .stt');
  expect(apart?.querySelector(".rem .lt")?.textContent).toBe("Back in 42m");
  expect(apart?.querySelector(".rem .tip")?.textContent).toMatch(/\d{2}:\d{2}/);
});

test("a limited row's button is described by the exact Back in time, and the time inside it is no tab stop", () => {
  const until = NOW + 42 * MIN;
  const row = (shown: number) =>
    subs([
      sub("work", {
        limitedUntil: new Date(until).toISOString(),
        usage: { fiveHour: win(1, shown), sevenDay: win(0.4, 4 * 24 * 60) },
      }),
    ]);
  const button = row(300).querySelector('[data-key="acc-work"]');
  expect(button?.getAttribute("aria-describedby")).toBe("back-work");
  const tip = button?.querySelector("#back-work");
  expect(tip?.textContent).toMatch(/\d{2}:\d{2}/);
  expect(tip?.getAttribute("aria-hidden")).toBe("true");
  expect(button?.querySelector(".rem .lt")?.textContent).toBe("Back in 42m");
  expect(button?.querySelector("[tabindex]")).toBeNull();
  // no Back in to describe it by when the limit lifts at a reset the row shows
  const same = row(42).querySelector('[data-key="acc-work"]');
  expect(same?.hasAttribute("aria-describedby")).toBe(false);
  expect(same?.querySelector(".rem")).toBeNull();
});

test("an account that is out of credit says so, and an available one says nothing", () => {
  const page = subs([apiKey("api-key", { outOfCredit: true }), sub("a")]);
  expect(page.querySelector('[data-name="api-key"] .stt')?.textContent).toBe(
    "Out of credit",
  );
  expect(page.querySelector('[data-name="api-key"] .stt')?.className).toContain(
    "fail",
  );
  expect(page.querySelector('[data-name="a"] .stt')).toBeNull();
});

test("the renewal line reads in days with its exact date on hover or focus, and a row with no renewal day has none", () => {
  const day = new Date(NOW + 6 * 24 * 3_600_000).getDate();
  const page = subs([sub("a", { renewalDay: day }), sub("b")]);
  const line = page.querySelector('[data-name="a"] .rn');
  expect(line?.querySelector(".lt")?.textContent).toBe("Renews in 6 days");
  expect(line?.getAttribute("tabindex")).toBe("0");
  expect(line?.querySelector(".tip")?.textContent).toMatch(
    /^\w{3} \d{1,2} \w{3}, renews on the \d{1,2}(st|nd|rd|th) each month$/,
  );
  expect(page.querySelector('[data-name="b"] .rn')).toBeNull();
});

test("the environments assigned an account show as chips under it", () => {
  const page = subs([
    sub("a", {
      environments: [
        { id: "env_1", name: "sky-dogfood4" },
        { id: "env_2", name: "kru" },
      ],
    }),
  ]);
  expect(
    [...page.querySelectorAll('[data-name="a"] .chips .tag')].map(
      (c) => c.textContent,
    ),
  ).toEqual(["sky-dogfood4", "kru"]);
});

test("the default account shows no environment chips: the ones listed under it chose nothing", () => {
  const page = subs([
    sub("default", {
      environments: [
        { id: "env_1", name: "sky" },
        { id: "env_2", name: "kru" },
      ],
    }),
  ]);
  expect(page.querySelector('[data-name="default"] .chips')).toBeNull();
});

test("no text on the page is joined by a dot", () => {
  const page = subs([
    sub("work", {
      limitedUntil: new Date(NOW + 42 * MIN).toISOString(),
      renewalDay: 20,
      usage: { fiveHour: win(1), sevenDay: win(0.5) },
    }),
  ]);
  expect(page.textContent).not.toMatch(/[·•]/);
});

const claude = (name: string, over: Partial<Credential> = {}) =>
  sub(name, { email: `${name}@x.dev`, ...over });
const accounts: Credential[] = [
  claude("default", { position: 1, email: "hi@justinsalas.dev" }),
  claude("work", {
    position: 2,
    limitedUntil: new Date(NOW + 42 * MIN).toISOString(),
    usage: { fiveHour: win(1), sevenDay: win(0.4) },
  }),
  claude("proton", {
    position: 3,
    usage: { fiveHour: win(0.33), sevenDay: win(0.21) },
  }),
  claude("almost-out", {
    position: 4,
    usage: { fiveHour: win(0.99), sevenDay: win(0.5) },
  }),
  sub("google", {
    position: 5,
    provider: "gemini",
    email: "salasjustin@gmail.com",
  }),
  apiKey("api-key", { position: 6, email: "justin@better.giving" }),
  apiKey("api-key:gone", {
    position: 7,
    email: "hi@justinsalas.dev",
    outOfCredit: true,
  }),
  apiKey("gemini-api-key", { position: 8, provider: "gemini" }),
];

function withControl(
  env: EnvironmentRow,
  running: boolean,
  more: Partial<EnvView> = {},
) {
  const agent: AgentRow = {
    id: "agt_c",
    envId: env.id,
    archivedAt: null,
    run: {
      id: "run_c",
      status: "running",
      state: "running",
      createdAt: ago(58),
      lastEventAt: ago(1),
      endedAt: null,
      claudeCredential: "proton",
    },
  };
  return render([env], running ? [agent] : [], false, {
    creds: accounts,
    control: { envId: env.id, state: "none" },
    ...more,
  });
}

test("the control offers Pool, then every account that fits the runtime in weight order, each with its mark, keys tagged", () => {
  const page = withControl(
    { ...env("sky-dogfood4"), claudeCredential: "work" },
    true,
  );
  const dialog = page.querySelector('[role="dialog"]');
  expect(dialog?.getAttribute("aria-label")).toBe(
    "Subscription for sky-dogfood4",
  );
  const options = [...(dialog?.querySelectorAll(".opt") ?? [])];
  expect(options.map((o) => o.querySelector(".nm")?.textContent)).toEqual([
    "Pool",
    "hi@justinsalas.dev",
    "work@x.dev",
    "proton@x.dev",
    "almost-out@x.dev",
    "justin@better.givingAPI key",
    "hi@justinsalas.devAPI key",
  ]);
  // no Google row for a Claude Code environment
  expect(dialog?.textContent).not.toContain("salasjustin@gmail.com");
  expect(
    [...(dialog?.querySelectorAll(".opt img") ?? [])].map((i) =>
      i.getAttribute("alt"),
    ),
  ).toEqual(Array(6).fill("Claude"));
  expect(dialog?.querySelector('[role="radiogroup"]')).not.toBeNull();
});

test("an agy environment is offered the Google account and the Gemini key, with the Gemini mark", () => {
  const page = withControl({ ...env("kru"), runtime: "agy" }, false);
  const options = [...page.querySelectorAll(".ctl .opt")];
  expect(options.map((o) => o.querySelector(".nm")?.textContent)).toEqual([
    "Pool",
    "salasjustin@gmail.com",
    "GeminiAPI key",
  ]);
  expect(
    [...page.querySelectorAll(".ctl .opt img")].map((i) =>
      i.getAttribute("alt"),
    ),
  ).toEqual(["Gemini", "Gemini"]);
});

test("the option for the pinned account is checked; with none set the default subscription is, not Pool", () => {
  const checked = (e: EnvironmentRow) =>
    withControl(e, false)
      .querySelector<HTMLInputElement>(
        ".ctl input:checked, .ctl input[checked]",
      )
      ?.getAttribute("value");
  expect(checked({ ...env("a"), claudeCredential: "proton" })).toBe("proton");
  expect(checked({ ...env("a"), claudeCredential: null })).toBe("default");
  expect(checked({ ...env("a") })).toBe("default");
  expect(checked({ ...env("a"), claudeCredential: "pool" })).toBe("pool");
});

test("a limited account shows a clock, the rest their lowest share left in the tone's text colour, a used-up key a failure glyph", () => {
  const page = withControl({ ...env("a"), claudeCredential: "work" }, false);
  const detail = (n: string) =>
    page
      .querySelector(`.ctl input[value="${n}"]`)
      ?.closest(".opt")
      ?.querySelector(".dt");
  expect(detail("work")?.className).toBe("dt wait");
  expect(detail("work")?.getAttribute("aria-label")).toBe("Limited");
  expect(detail("work")?.textContent).toBe("");
  expect(detail("proton")?.textContent).toBe("67% left");
  expect(detail("proton")?.className).toBe("dt fig wait");
  expect(detail("almost-out")?.textContent).toBe("1% left");
  expect(detail("almost-out")?.className).toBe("dt fig fail");
  expect(detail("api-key:gone")?.className).toBe("dt fail");
  expect(detail("api-key:gone")?.getAttribute("aria-label")).toBe(
    "Out of credit",
  );
  expect(detail("api-key")).toBeNull();
});

test("an option's figure is green from 80 left, orange from 20 to 79, red under 20, and an expired window counts as 100 left", () => {
  const one = (name: string, fiveHour: ReturnType<typeof win>) =>
    claude(name, { usage: { fiveHour, sevenDay: win(0) } });
  const page = withControl({ ...env("a"), claudeCredential: "e80" }, false, {
    creds: [
      one("e80", win(0.2)),
      one("e79", win(0.21)),
      one("e20", win(0.8)),
      one("e19", win(0.81)),
      one("expired", win(1, -5)),
    ],
  });
  const detail = (n: string) =>
    page
      .querySelector(`.ctl input[value="${n}"]`)
      ?.closest(".opt")
      ?.querySelector(".dt");
  const read = (n: string) => [detail(n)?.className, detail(n)?.textContent];
  expect(read("e80")).toEqual(["dt fig ok", "80% left"]);
  expect(read("e79")).toEqual(["dt fig wait", "79% left"]);
  expect(read("e20")).toEqual(["dt fig wait", "20% left"]);
  expect(read("e19")).toEqual(["dt fig fail", "19% left"]);
  expect(read("expired")).toEqual(["dt fig ok", "100% left"]);
});

test("the order of use is the pinned account, then Pool, with the pinned mark decorative; a pool pin has no chain", () => {
  const pinned = withControl(
    { ...env("a"), claudeCredential: "proton" },
    false,
  );
  const chain = pinned.querySelector(".chain");
  expect(chain?.getAttribute("aria-label")).toBe("Order of use");
  expect(chain?.textContent).toBe("proton@x.devPool");
  expect(chain?.querySelector("img")?.getAttribute("alt")).toBe("");
  expect(
    withControl({ ...env("a"), claudeCredential: "pool" }, false).querySelector(
      ".chain",
    ),
  ).toBeNull();
});

test("Pool may use API keys is a labelled switch that follows the environment's fallback", () => {
  const sw = (e: EnvironmentRow) =>
    withControl(e, false).querySelector('.ctl [role="switch"]');
  expect(
    sw({ ...env("a"), claudeFallback: "api-key" })?.getAttribute(
      "aria-checked",
    ),
  ).toBe("true");
  expect(
    sw({ ...env("a"), claudeFallback: "none" })?.getAttribute("aria-checked"),
  ).toBe("false");
  expect(sw(env("a"))?.textContent).toBe("Pool may use API keys");
});

test("a pick writes at once with its value, the switch writes the fallback, and Done closes: there is no Save", () => {
  const writes: string[] = [];
  const page = withControl({ ...env("a"), claudeCredential: "proton" }, false, {
    onPick: (e, value) => writes.push(`${e.name}:${value}`),
    onPoolKeys: (e, on) => writes.push(`${e.name}:keys:${on}`),
    onCloseControl: () => writes.push("close"),
  });
  const radio = page.querySelector<HTMLInputElement>(
    '.ctl input[value="work"]',
  );
  radio?.dispatchEvent(new Event("change", { bubbles: true }));
  page.querySelector<HTMLElement>('.ctl [role="switch"]')?.click();
  page.querySelector<HTMLElement>('[data-key="control-done"]')?.click();
  expect(writes).toEqual(["a:work", "a:keys:false", "close"]);
  expect(page.textContent).not.toContain("Save");
  expect(page.querySelector('[data-key="control-done"]')?.textContent).toBe(
    "Done",
  );
});

test("Pool and the default subscription are written as pool and default", () => {
  const writes: string[] = [];
  const page = withControl({ ...env("a"), claudeCredential: "proton" }, false, {
    onPick: (_, value) => writes.push(value),
  });
  for (const value of ["pool", "default"])
    page
      .querySelector(`.ctl input[value="${value}"]`)
      ?.dispatchEvent(new Event("change", { bubbles: true }));
  expect(writes).toEqual(["pool", "default"]);
});

test("a write's outcome shows in the control: Saved, or Couldn't save with Try again", () => {
  const saved = withControl(env("a"), false, {
    control: { envId: "env_a", state: "saved" },
  });
  expect(saved.querySelector(".pf .sd")?.textContent).toBe("Saved");
  const failed = withControl(env("a"), false, {
    control: { envId: "env_a", state: "failed" },
  });
  expect(failed.querySelector(".pf .sd.f")?.textContent).toBe("Couldn't save");
  expect(failed.querySelector('[data-key="retry-control"]')?.textContent).toBe(
    "Try again",
  );
});

test("an environment name opens the control as a button that says whether it is open; Codex and fx names open nothing", () => {
  const opened: string[] = [];
  const page = render(
    [env("a"), { ...env("codex"), runtime: "codex" }],
    [],
    false,
    {
      onOpenControl: (id) => opened.push(id),
      creds: accounts,
    },
  );
  const name = page.querySelector<HTMLButtonElement>('[data-key="env-env_a"]');
  expect(name?.getAttribute("aria-expanded")).toBe("false");
  expect(name?.getAttribute("aria-haspopup")).toBe("dialog");
  name?.click();
  expect(opened).toEqual(["env_a"]);
  expect(page.querySelector('[data-key="env-env_codex"]')).toBeNull();
  const open = withControl(env("a"), false);
  expect(
    open.querySelector('[data-key="env-env_a"]')?.getAttribute("aria-expanded"),
  ).toBe("true");
});

test("the runtime shows as its provider's mark alone: Gemini for agy, OpenAI for Codex, nothing for Claude Code", () => {
  const page = render(
    [
      { ...env("kru"), runtime: "agy" },
      { ...env("kru-codex"), runtime: "codex" },
      env("plain"),
    ],
    [],
    false,
    { creds: accounts },
  );
  const marks = (n: string) =>
    [...page.querySelectorAll(`[data-key="idle-env_${n}"] img`)].map((i) => [
      i.getAttribute("src"),
      i.getAttribute("alt"),
      i.getAttribute("width"),
    ]);
  expect(marks("kru")).toEqual([["/ui/gemini.svg", "agy", "16"]]);
  expect(marks("kru-codex")).toEqual([["/ui/openai.svg", "Codex", "16"]]);
  expect(marks("plain")).toEqual([]);
});

test("a pinned account shows under the environment's name with its mark, and a clock when it is limited; none for the default or the pool", () => {
  const rows = [
    { ...env("pinned"), claudeCredential: "work" },
    { ...env("free"), claudeCredential: "proton" },
    { ...env("plain"), claudeCredential: null },
    { ...env("pooled"), claudeCredential: "pool" },
  ];
  const agents: AgentRow[] = rows.map((e) => ({
    id: `agt_${e.name}`,
    envId: e.id,
    archivedAt: null,
    run: {
      id: `run_${e.name}`,
      status: "running",
      state: "running",
      createdAt: ago(10),
      lastEventAt: ago(1),
      endedAt: null,
    },
  }));
  const page = render(rows, agents, false, { creds: accounts });
  const line = (n: string) =>
    page.querySelector(`[data-env="env_${n}"] .env .sub`);
  expect(line("pinned")?.textContent).toBe("work@x.dev");
  expect(line("pinned")?.querySelector("img")?.getAttribute("alt")).toBe(
    "Claude",
  );
  expect(
    line("pinned")?.querySelector(".lim")?.getAttribute("aria-label"),
  ).toBe("Limited");
  expect(line("free")?.querySelector(".lim")).toBeNull();
  expect(line("plain")).toBeNull();
  expect(line("pooled")).toBeNull();
});

test("a running row shows the account its run is on only when that isn't the pinned one", () => {
  const pinnedWork = { ...env("a"), claudeCredential: "work" };
  const run = (credential: string): AgentRow => ({
    id: "agt_a",
    envId: "env_a",
    archivedAt: null,
    run: {
      id: "run_a",
      status: "running",
      state: "running",
      createdAt: ago(58),
      lastEventAt: ago(1),
      endedAt: null,
      claudeCredential: credential,
    },
  });
  const line = (credential: string) =>
    render([pinnedWork], [run(credential)], false, {
      creds: accounts,
    }).querySelector('[data-env="env_a"] .st .acct');
  expect(line("work")).toBeNull();
  expect(line("proton")?.textContent).toBe("proton@x.dev");
  expect(line("proton")?.querySelector("img")?.getAttribute("alt")).toBe(
    "Claude",
  );
});

test("the Environments table keeps one rule, under its column names", () => {
  expect(css).toMatch(
    /\.cols \{[^}]*border-bottom: 1px solid var\(--color-line\)/,
  );
  expect(css).not.toMatch(/\.row \{[^}]*border-bottom/);
  expect(css).not.toMatch(/\.gl \{[^}]*border-bottom/);
});

test("the top bar says Live beside Sign out, and Reconnecting with the stream down; there is no Updated stamp", () => {
  const bar = (live: boolean | null) =>
    shell({
      tab: "environments",
      showSubscriptions: true,
      blocked: 2,
      live,
      heading: h("h1", { class: "sr" }, "Environments"),
      banner: null,
      body: h("main"),
      onTab: () => {},
      onSignOut: () => {},
    });
  const on = bar(true);
  expect(on.querySelector(".live")?.textContent).toBe("Live");
  expect(on.querySelector(".live")?.className).toBe("live");
  expect(on.querySelector(".live")?.nextElementSibling?.textContent).toBe(
    "Sign out",
  );
  expect(on.querySelector(".stamp")).toBeNull();
  const off = bar(false);
  expect(off.querySelector(".live")?.textContent).toBe("Reconnecting");
  expect(off.querySelector(".live")?.className).toBe("live off");
  // before the stream first answers, the indicator holds its place unseen
  const first = bar(null).querySelector(".live");
  expect(first?.className).toBe("live wait");
  expect(first?.getAttribute("aria-hidden")).toBe("true");
});

test("sign-in has one labelled key field, a Sign in button and a status line", () => {
  const page = loginView({
    message: "That key was not accepted.",
    checking: false,
    onSubmit: () => {},
  });
  expect(page.querySelector("label")?.textContent).toBe("Key");
  expect(page.querySelector("input")?.getAttribute("type")).toBe("password");
  expect(page.querySelector("button")?.textContent).toBe("Sign in");
  expect(page.querySelector('[role="status"]')?.textContent).toBe(
    "That key was not accepted.",
  );
  const checking = loginView({
    message: "",
    checking: true,
    onSubmit: () => {},
  });
  expect(checking.querySelector("input")?.hasAttribute("disabled")).toBe(true);
  expect(checking.querySelector('[role="status"]')?.textContent).toBe(
    "Checking the key",
  );
});

const css = readFileSync(
  join(process.cwd(), "apps/ui/public/style.css"),
  "utf8",
);

test("the stylesheet's blocks balance and every rule has a selector, so the page fills its width", () => {
  expect(css.split("{").length).toBe(css.split("}").length);
  // a rule left as a bare `&` once made the page shrink to its content on a phone
  expect(css).not.toMatch(/^\s*&\s*\{/m);
});

test("the stylesheet holds the Lanes tokens and loads nothing from outside", () => {
  for (const token of [
    "--color-paper",
    "--color-ink",
    "--color-ink-2",
    "--color-ink-3",
    "--color-tint",
    "--color-line",
    "--color-wait",
    "--color-wait-text",
    "--color-fail",
    "--color-fail-text",
    "--radius",
    "--font-lanes",
    "--font-figures",
  ])
    expect(css).toContain(`${token}:`);
  expect(css).not.toContain("--color-c-");
  expect(css).not.toContain("--font-c-");
  expect(css).not.toMatch(/https?:\/\//);
  expect(css).toContain("/ui/inter.woff2");
});

test("the wait and fail text colours are the darker step that clears APCA Lc 75 on paper and tint", () => {
  expect(css).toContain("--color-wait-text: #734900;");
  expect(css).toContain("--color-fail-text: #95291a;");
});

test("the handle takes no page scroll, and the text rules keep to the design", () => {
  expect(css).toMatch(/\.grip \{[^}]*touch-action: none/);
  // hierarchy comes from size and colour: nothing is set heavier than 500
  expect(css).not.toMatch(/font-weight:\s*[6-9]00|font:\s*[6-9]00/);
  // no stripe on the left edge of anything
  expect(css).not.toMatch(/border-left:\s*\d+px solid/);
});

test("the mid-width layout keeps the switch column from overflowing", () => {
  const block =
    /@media \(min-width: 908px\) and \(max-width: 1199px\) \{[\s\S]*?\n\}/.exec(
      css,
    )?.[0] ?? "";
  expect(block).toContain("minmax(190px, 1fr)");
});

/** The text of each `@keyframes` block, nested ones included. */
function keyframes(sheet: string) {
  const out: string[] = [];
  let at = sheet.indexOf("@keyframes");
  while (at !== -1) {
    const open = sheet.indexOf("{", at);
    let depth = 0;
    let end = open;
    for (; end < sheet.length; end++) {
      if (sheet[end] === "{") depth++;
      else if (sheet[end] === "}" && --depth === 0) break;
    }
    out.push(sheet.slice(open + 1, end));
    at = sheet.indexOf("@keyframes", end);
  }
  return out;
}

test("motion moves only transform, opacity, clip-path and background-color, and nothing transitions all", () => {
  expect(css).not.toMatch(/transition(-property)?:\s*all\b/);
  const transitions = [...css.matchAll(/transition:\s*([^;]+);/g)].map(
    (m) => m[1] ?? "",
  );
  expect(transitions.length).toBeGreaterThan(0);
  for (const list of transitions)
    for (const part of list.split(/,(?![^(]*\))/))
      expect([
        "transform",
        "opacity",
        "clip-path",
        "background-color",
        // an account row opens on a grid row; its content shows once the row has room, and hides after it closes
        "grid-template-rows",
        "visibility",
        "overflow",
        "none",
      ]).toContain(part.trim().split(/\s+/)[0]);
  const frames = keyframes(css);
  expect(frames.length).toBeGreaterThan(0);
  // the heights the spec opens (banner, Saved and Undo, an account row) ride a grid row; the icon morph unblurs
  for (const block of frames)
    for (const decl of block.matchAll(/([a-z-]+)\s*:/g))
      expect([
        "transform",
        "opacity",
        "clip-path",
        "background-color",
        "grid-template-rows",
        "filter",
      ]).toContain(decl[1]);
});

test("the motion curves and the flash colour are tokens, and reduced motion drops the ring and keeps the cues", () => {
  expect(css).toContain("--ease-out: cubic-bezier(0.23, 1, 0.32, 1);");
  expect(css).toContain("--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);");
  expect(css).toContain("--color-flash: rgba(242, 177, 60, 0.22);");
  const reduced =
    /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/.exec(css)?.[0] ??
    "";
  expect(reduced).toMatch(/\.dot::after \{\s*display: none;/);
  expect(reduced).toContain("--duration-flash: 600ms");
  // movement goes; the opacity cue stays
  for (const block of keyframes(reduced))
    expect(block).not.toMatch(/translate|scale\(0|scale\(2|blur/);
});

// what each environment is building -------------------------------------------

const counted = (name: string, buildingCount: number): EnvironmentRow => ({
  ...env(name),
  buildingCount,
  hasGithub: true,
});

test("a count chip follows the name, idle names too; a zero shows nothing", () => {
  const page = render(
    [counted("a", 3), counted("trail", 2), counted("quiet", 0)],
    [waiting],
  );
  const chip = page.querySelector<HTMLButtonElement>(
    '[data-env="env_a"] .en .cnt',
  );
  expect(chip?.tagName).toBe("BUTTON");
  expect(chip?.getAttribute("type")).toBe("button");
  expect(chip?.textContent).toBe("3");
  expect(chip?.getAttribute("aria-label")).toBe("3 building on a");
  expect(chip?.getAttribute("aria-expanded")).toBe("false");
  expect(chip?.getAttribute("aria-controls")).toBe("bld-env_a");
  // the branch glyph is decoration beside the figure
  expect(chip?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  const idle = page.querySelector('[data-key="idle-env_trail"] .cnt');
  expect(idle?.getAttribute("aria-label")).toBe("2 building on trail");
  expect(page.querySelector('[data-key="idle-env_quiet"] .cnt')).toBeNull();
});

test("a zero chip stays while it holds focus, closed, so closing its panel from the keyboard keeps focus on it", () => {
  const quiet = [counted("quiet", 0), counted("other", 0)];
  const page = render(quiet, [], false, { focusKey: "cnt-env_quiet" });
  const chip = page.querySelector('[data-key="cnt-env_quiet"]');
  expect(chip?.tagName).toBe("BUTTON");
  expect(chip?.textContent).toBe("0");
  expect(chip?.getAttribute("aria-expanded")).toBe("false");
  expect(page.querySelector('[data-key="cnt-env_other"]')).toBeNull();
});

test("pressing a chip asks to open or close that environment's panel", () => {
  const toggled: string[] = [];
  const page = render([counted("trail", 2)], [], false, {
    onToggleBuilding: (id) => toggled.push(id),
  });
  page.querySelector<HTMLButtonElement>(".cnt")?.click();
  expect(toggled).toEqual(["env_trail"]);
});

const item = (
  n: number,
  state: AgentState,
  pr: Partial<NonNullable<BuildingItem["pr"]>> | null,
  landed = false,
): BuildingItem => ({
  agentId: `agt_${n}` as BuildingItem["agentId"],
  branch: `bgp-${n}/branch-${n}`,
  branchUrl: `https://github.com/o/r/tree/bgp-${n}/branch-${n}`,
  run: { state, changedAt: ago(6 * n) },
  pr:
    pr === null
      ? null
      : {
          number: 350 + n,
          url: `https://github.com/o/r/pull/${350 + n}`,
          title: `Title ${n}`,
          state: "open",
          mergedAt: null,
          closedAt: null,
          ...pr,
        },
  landed,
});

const ITEMS = [
  item(1, "waiting_approval", {}),
  item(2, "running", { state: "draft" }),
  item(3, "finished", {}),
  item(4, "finished", { state: "merged", mergedAt: ago(180) }, true),
];

const opened = (panel: Partial<BuildingPanel>, name = "a") =>
  new Map([
    [
      `env_${name}`,
      {
        status: "checked" as const,
        items: ITEMS,
        lookedUpAt: ago(15),
        checkedAt: NOW,
        ...panel,
      },
    ],
  ]);

const panelOf = (page: HTMLElement) =>
  page.querySelector<HTMLElement>("#bld-env_a");

test("an open panel sits right under its row, the width of the table, and its chip says it is open", () => {
  const page = render([counted("a", 3), counted("b", 1)], [waiting], false, {
    building: opened({}),
  });
  const row = page.querySelector('[data-env="env_a"]');
  const wrap = row?.nextElementSibling;
  expect(wrap?.classList.contains("pnw")).toBe(true);
  expect(wrap?.querySelector("section")).toBe(panelOf(page));
  expect(panelOf(page)?.getAttribute("aria-label")).toBe("Building on a");
  expect(row?.querySelector(".cnt")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
});

test.each([
  ["checked", "checked"],
  ["checking", "checking"],
] as const)(
  "a branch or pull request whose URL isn't GitHub's shows its text unlinked, %s",
  (_, status) => {
    const unsafe = {
      ...item(1, "running", { url: "javascript:alert(1)" }),
      branchUrl: "javascript:alert(2)",
    };
    const page = render([counted("a", 2)], [waiting], false, {
      building: opened({ status, items: [unsafe, item(2, "running", {})] }),
    });
    const [bad, good] = panelOf(page)?.querySelectorAll(".bi") ?? [];
    expect(bad?.querySelector("a")).toBeNull();
    expect(bad?.querySelector(".br")?.textContent).toBe("bgp-1/branch-1");
    expect(bad?.textContent).toContain("#351");
    // a span's title reaches no keyboard or touch, so the unlinked pull request carries none
    expect(bad?.querySelector(".pr")?.tagName).toBe("SPAN");
    expect(bad?.querySelector(".pr")?.hasAttribute("title")).toBe(false);
    expect(bad?.querySelector(".br")?.hasAttribute("title")).toBe(false);
    expect(good?.querySelector("a.br")?.getAttribute("href")).toBe(
      "https://github.com/o/r/tree/bgp-2/branch-2",
    );
    expect(good?.querySelector("a[href$='/pull/352']")).not.toBeNull();
  },
);

// `@sky/shared` serves a GitHub URL when `githubHrefOf` returns one
const sharedIsGithubUrl = (url: string) => githubHrefOf(url) !== null;

// the literal verdicts, so both sides accepting or both rejecting a wrong input still fails
const GITHUB_URL_VERDICTS: [string, boolean][] = [
  ["https://github.com/o/r/pull/1", true],
  ["https://github.com/o/r/tree/a/b", true],
  ["https://github.com/org/repo/pull/7", true],
  ["https://github.com", true],
  ["https://github.com/o/r/../x", true],
  ["https://github.com?q=1", true],
  ["https://github.com\\@evil.com/x", false],
  ["https:github.com/x", false],
  ["https://evil.com@github.com/x", false],
  ["https://u@github.com/x", false],
  ["https://@github.com/x", false],
  ["https://github.com:8443/x", false],
  ["https://github.com:443/x", false],
  [" https://github.com/x", false],
  ["https://github.com/x ", false],
  ["\thttps://github.com/x", false],
  ["https://github.com/x\n", false],
  ["https://git\thub.com/x", false],
  ["https://github.com/a b", false],
  ["https://github.com./x", false],
  ["https://user@github.com/o/r", false],
  ["http://github.com/o/r", false],
  ["https://github.com.evil.example/o/r", false],
  ["https://evil.example/github.com/", false],
  ["https://api.github.com/repos/o/r", false],
  ["javascript:alert(1)", false],
  ["//github.com/o/r", false],
  ["github.com/o/r", false],
  ["", false],
];

test("the page's GitHub URL check gives the verdicts the shared check does", () => {
  const urls = GITHUB_URL_VERDICTS.map(([url]) => url);
  const verdicts = GITHUB_URL_VERDICTS.map(([, ok]) => ok);
  expect(urls.map(sharedIsGithubUrl)).toEqual(verdicts);
  expect(urls.map(isGithubUrl)).toEqual(verdicts);
});

// githubHrefOf is case-sensitive on `https://github.com`
test("the page's GitHub URL check refuses an upper-case scheme or host, as the shared one does", () => {
  expect(isGithubUrl("HTTPS://github.com/x")).toBe(false);
  expect(isGithubUrl("https://GitHub.com/x")).toBe(false);
  expect(isGithubUrl("HTTPS://GITHUB.COM/o/r")).toBe(false);
});

/** The panel a screen reader meets: a region named for its environment, the chip pointing at it, its items its own list. */
function expectRegion(page: HTMLElement, name: string, items: number) {
  const region = page.querySelector<HTMLElement>(`#bld-env_${name}`);
  expect(region?.getAttribute("role")).toBe("region");
  expect(region?.getAttribute("aria-label")).toBe(`Building on ${name}`);
  const chip = page.querySelector(`[data-key="cnt-env_${name}"]`);
  expect(chip?.getAttribute("aria-expanded")).toBe("true");
  expect(chip?.getAttribute("aria-label")).toMatch(
    new RegExp(`^\\d+ building on ${name}$`),
  );
  expect(page.querySelector(`#${chip?.getAttribute("aria-controls")}`)).toBe(
    region,
  );
  const lists = region?.querySelectorAll('[role="list"]');
  expect(lists).toHaveLength(1);
  const list = lists?.[0];
  expect(list?.tagName).toBe("UL");
  expect([...(list?.children ?? [])].map((i) => i.tagName)).toEqual(
    Array(items).fill("LI"),
  );
  expect(region?.querySelectorAll(".bi")).toHaveLength(items);
  expect(region?.querySelector('[role="row"], [role="cell"]')).toBeNull();
}

test("under a table row the panel is one row whose one cell spans every column, holding a labelled region with its own list", () => {
  const page = render([counted("a", 3), counted("b", 1)], [waiting], false, {
    building: opened({}),
  });
  const columns = page.querySelectorAll('[role="columnheader"]').length;
  expect(columns).toBe(5);
  const wrap = page.querySelector('[data-env="env_a"]')?.nextElementSibling;
  expect(wrap?.getAttribute("role")).toBe("row");
  const cells = wrap?.querySelectorAll('[role="cell"]');
  expect(cells).toHaveLength(1);
  expect(cells?.[0]?.getAttribute("aria-colspan")).toBe(String(columns));
  expect(cells?.[0]?.firstElementChild).toBe(panelOf(page));
  expectRegion(page, "a", 4);
});

test("an idle name's panel is the same region and list, with no table row or cell around it", () => {
  const page = render([counted("a", 2), counted("b", 0)], [], false, {
    building: opened({}),
  });
  const wrap = page.querySelector(
    '[data-key="idle-env_a"]',
  )?.nextElementSibling;
  expect(wrap?.hasAttribute("role")).toBe(false);
  expect(wrap?.querySelector("[role]")).toBe(panelOf(page));
  expectRegion(page, "a", 4);
});

test("an idle name's panel follows its name in the names list, breaking the flow", () => {
  const page = render([counted("a", 2), counted("b", 0)], [], false, {
    building: opened({}),
  });
  const name = page.querySelector('[data-key="idle-env_a"]');
  expect(name?.nextElementSibling?.classList.contains("pnw")).toBe(true);
  expect(name?.nextElementSibling?.parentElement?.className).toBe("names");
  expect(
    name?.nextElementSibling?.nextElementSibling?.getAttribute("data-key"),
  ).toBe("idle-env_b");
});

test("items keep the API's order, and a landed one reads a step lighter", () => {
  const page = render([counted("a", 3)], [waiting], false, {
    building: opened({}),
  });
  const items = [...(panelOf(page)?.querySelectorAll(".bi") ?? [])];
  expect(items.map((i) => i.querySelector(".br .tx")?.textContent)).toEqual([
    "bgp-1/branch-1",
    "bgp-2/branch-2",
    "bgp-3/branch-3",
    "bgp-4/branch-4",
  ]);
  expect(items.map((i) => i.classList.contains("ld"))).toEqual([
    false,
    false,
    false,
    true,
  ]);
  expect(items.map((i) => i.querySelector(".bps")?.textContent)).toEqual([
    "Open",
    "Draft",
    "Open",
    "Merged",
  ]);
  expect(items.map((i) => i.querySelector(".brs")?.textContent)).toEqual([
    "Waiting on approval",
    "Running",
    "Finished",
    "Finished",
  ]);
});

test("a pull request's number and title are one link to GitHub in a new tab, with a non-breaking space between", () => {
  const page = render([counted("a", 3)], [waiting], false, {
    building: opened({}),
  });
  const first = panelOf(page)?.querySelector(".bi");
  const pr = first?.querySelector<HTMLAnchorElement>("a.pr");
  expect(pr?.getAttribute("href")).toBe("https://github.com/o/r/pull/351");
  expect(pr?.textContent).toBe("#351 Title 1");
  expect(pr?.getAttribute("target")).toBe("_blank");
  expect(pr?.getAttribute("rel")).toBe("noopener noreferrer");
  expect(pr?.querySelectorAll("a")).toHaveLength(0);
  const links = [...(first?.querySelectorAll("a") ?? [])];
  expect(links.filter((a) => a.href.includes("/pull/"))).toHaveLength(1);
  const branch = first?.querySelector<HTMLAnchorElement>("a.br");
  expect(branch?.getAttribute("href")).toBe(
    "https://github.com/o/r/tree/bgp-1/branch-1",
  );
  expect(branch?.getAttribute("target")).toBe("_blank");
});

test("branch and title truncate on one line with the full text as their title; number and states never do", () => {
  const page = render([counted("a", 3)], [waiting], false, {
    building: opened({}),
  });
  const first = panelOf(page)?.querySelector(".bi");
  expect(first?.querySelector(".br .tx")?.getAttribute("title")).toBe(
    "bgp-1/branch-1",
  );
  expect(first?.querySelector(".pr")?.getAttribute("title")).toBe(
    "#351 Title 1",
  );
  expect(css).toMatch(
    /\.tx \{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/,
  );
  expect(css).toMatch(
    /\.pr \{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/,
  );
  expect(css).toMatch(/\.bps,\n\.brs \{[^}]*white-space: nowrap;/);
});

test("each item's time is relative, with the exact time on hover or focus", () => {
  const page = render([counted("a", 3)], [waiting], false, {
    building: opened({}),
  });
  const when = panelOf(page)?.querySelector(".bi .when");
  expect(when?.querySelector(".lt")?.textContent).toBe("6 min ago");
  expect(when?.querySelector(".tip")?.textContent).toBe("10:38");
  expect(when?.getAttribute("tabindex")).toBe("0");
});

test("checked: the status line says so, with a bare refresh glyph that asks GitHub again", () => {
  const asked: string[] = [];
  const page = render([counted("a", 3)], [waiting], false, {
    building: opened({}),
    onCheckBuilding: (id) => asked.push(id),
  });
  const line = panelOf(page)?.querySelector(".pst");
  expect(line?.textContent).toBe("Checked just now");
  const again = line?.querySelector<HTMLButtonElement>("button.gb");
  expect(again?.getAttribute("aria-label")).toBe("Refresh from GitHub");
  expect(again?.textContent).toBe("");
  again?.click();
  expect(asked).toEqual(["env_a"]);
  const later = render([counted("a", 3)], [waiting], false, {
    building: opened({ checkedAt: NOW - 5 * MIN }),
  });
  expect(panelOf(later)?.querySelector(".pst")?.textContent).toBe(
    "Checked 5 min ago",
  );
});

test("checking: a turning glyph, branches, run states and numbers at once, skeletons for titles and PR states, and no landed rows yet", () => {
  const page = render([counted("a", 3)], [waiting], false, {
    building: opened({ status: "checking" }),
  });
  const panel = panelOf(page);
  // the list is what is busy; the panel's live line sits outside it
  expect(panel?.querySelector(".bl")?.getAttribute("aria-busy")).toBe("true");
  expect(panel?.querySelectorAll("[aria-busy]")).toHaveLength(1);
  expect(panel?.hasAttribute("aria-busy")).toBe(false);
  expect(panel?.querySelector(".pst")?.textContent).toBe("Checking GitHub");
  expect(panel?.querySelector(".pst svg")?.classList.contains("spin")).toBe(
    true,
  );
  const items = [...(panel?.querySelectorAll(".bi") ?? [])];
  expect(items).toHaveLength(3);
  const first = items[0];
  // only the number is a link while the title is unknown
  expect(first?.querySelector("a.n")?.textContent).toBe("#351");
  expect(first?.querySelector(".pr .t")).toBeNull();
  expect(first?.querySelectorAll(".sk")).toHaveLength(2);
  expect(first?.querySelector(".brs")?.textContent).toBe("Waiting on approval");
  // before Sky's own answer there is only the line
  const empty = render([counted("a", 3)], [waiting], false, {
    building: opened({ status: "checking", items: null }),
  });
  expect(panelOf(empty)?.querySelectorAll(".bi")).toHaveLength(0);
});

test("when GitHub's answer lands, an item's run state and time are the nodes already there, so a focused time keeps focus", () => {
  const page = render([counted("a", 3)], [waiting], false, {
    building: opened({ status: "checking" }),
  });
  document.body.replaceChildren(page);
  const first = panelOf(page)?.querySelector(".bi");
  const run = first?.querySelector(".brs");
  const time = first?.querySelector<HTMLElement>(".when");
  time?.focus();
  expect(document.activeElement).toBe(time);
  // the pull request cell changes tag and its state's placeholder is keyed apart: neither throws off the cells after them
  patch(
    page,
    render([counted("a", 3)], [waiting], false, { building: opened({}) }),
  );
  const answered = panelOf(page)?.querySelector(".bi");
  expect(answered).toBe(first);
  expect(answered?.querySelector("a.pr .t")?.textContent).toBe("Title 1");
  expect(answered?.querySelector(".brs")).toBe(run);
  expect(answered?.querySelector(".when")).toBe(time);
  expect(document.activeElement).toBe(time);
  document.body.replaceChildren();
});

test("failed: Couldn't reach GitHub, the last good lookup's time, and Try again", () => {
  const asked: string[] = [];
  const page = render([counted("a", 3)], [waiting], false, {
    building: opened({ status: "failed" }),
    onCheckBuilding: (id) => asked.push(id),
  });
  const line = panelOf(page)?.querySelector(".pst");
  expect(line?.querySelector(".m")?.textContent).toBe(
    "Couldn't reach GitHub" + "Last known 15 min ago" + "10:29",
  );
  const retry = line?.querySelector<HTMLButtonElement>("button.btn");
  expect(retry?.textContent).toBe("Try again");
  retry?.click();
  expect(asked).toEqual(["env_a"]);
  // the items stay as last known
  expect(panelOf(page)?.querySelectorAll(".bi")).toHaveLength(4);
});

test.each([
  [
    "checking before Sky's first answer",
    { status: "checking", items: null },
    "",
  ],
  ["checking with Sky's items", { status: "checking" }, "Checking GitHub"],
  ["GitHub failing", { status: "failed" }, "Couldn't reach GitHub"],
  [
    "Sky failing",
    { status: "unloaded", items: null },
    "Couldn't load this from Sky",
  ],
  ["checked", {}, ""],
] as const)(
  "%s: the panel's one live line is first in it, outside anything busy, and says it once",
  (_, panel, said) => {
    const page = render([counted("a", 3)], [waiting], false, {
      building: opened(panel),
    });
    const lines = panelOf(page)?.querySelectorAll('[role="status"]');
    expect(lines).toHaveLength(1);
    const line = lines?.[0];
    expect(line).toBe(panelOf(page)?.firstElementChild);
    expect(line?.getAttribute("aria-live")).toBe("polite");
    expect(line?.getAttribute("data-key")).toBe("say-env_a");
    expect(line?.closest("[aria-busy]")).toBeNull();
    expect(line?.textContent).toBe(said);
    // the words a reader hears from the live line are hidden where they also show
    if (said) {
      const shown = [
        ...(panelOf(page)?.querySelectorAll(".pst .lbl") ?? []),
      ].find((lbl) => lbl.textContent === said);
      expect(shown?.getAttribute("aria-hidden")).toBe("true");
    }
  },
);

test("no connector: the line names it once, and each branch takes the title's place", () => {
  const page = render([counted("a", 1)], [waiting], false, {
    building: opened({
      status: "no-connector",
      items: [item(5, "running", null)],
      lookedUpAt: null,
    }),
  });
  const panel = panelOf(page);
  expect(panel?.querySelector(".pst")?.textContent).toBe(
    "PR details need the GitHub connector",
  );
  const only = panel?.querySelector(".bi");
  expect(only?.classList.contains("np")).toBe(true);
  expect(only?.querySelector(".pr, .bps")).toBeNull();
  expect(only?.querySelector(".brs")?.textContent).toBe("Running");
});

test("empty: checked with nothing building says so, and the chip reads 0 while the panel is open", () => {
  const page = render([counted("a", 0)], [waiting], false, {
    building: opened({ items: [] }),
    countOf: () => 0,
  });
  expect(panelOf(page)?.querySelector(".nil")?.textContent).toBe(
    "Nothing building",
  );
  expect(page.querySelector('[data-env="env_a"] .cnt')?.textContent).toBe("0");
});

test("a live run state carries its class on the glyph, in the State column and in the panel", () => {
  const running: AgentRow = {
    ...waiting,
    id: "agt_b",
    envId: "env_b",
    run: {
      ...(waiting.run as AgentRun),
      id: "run_b",
      status: "running",
      state: "running",
      lastEventAt: ago(1),
    },
  };
  const page = render(
    [counted("a", 3), counted("b", 1)],
    [waiting, running],
    false,
    {
      building: opened({}),
    },
  );
  expect(
    page
      .querySelector('[data-env="env_a"] .st > svg')
      ?.classList.contains("waiting"),
  ).toBe(true);
  expect(
    page
      .querySelector('[data-env="env_b"] .st > svg')
      ?.classList.contains("running"),
  ).toBe(true);
  const states = [...(panelOf(page)?.querySelectorAll(".brs svg") ?? [])].map(
    (s) => [...s.classList].filter((c) => c === "running" || c === "waiting"),
  );
  expect(states).toEqual([["waiting"], ["running"], [], []]);
});

test("the State column: the status is the primary line beside its glyph, the account under it is secondary", () => {
  const pinnedWork = { ...counted("a", 1), claudeCredential: "work" };
  const run: AgentRow = {
    id: "agt_a",
    envId: "env_a",
    archivedAt: null,
    run: {
      id: "run_a",
      status: "running",
      state: "running",
      createdAt: ago(58),
      lastEventAt: ago(1),
      endedAt: null,
      claudeCredential: "proton",
    },
  };
  const st = render([pinnedWork], [run], false, {
    creds: accounts,
  }).querySelector('[data-env="env_a"] .st');
  const [glyph, text] = [...(st?.children ?? [])];
  expect(glyph?.tagName.toLowerCase()).toBe("svg");
  expect(text?.firstElementChild?.tagName).toBe("B");
  expect(text?.firstElementChild?.textContent).toBe("Running");
  expect(text?.lastElementChild?.classList.contains("acct")).toBe(true);
  // 12px on a 16px line in ink-3, the mark 11px at 55%
  expect(css).toMatch(
    /\.sub,\n\.st \.acct \{[^}]*font-size: 12px;[^}]*line-height: 16px;[^}]*color: var\(--color-ink-3\);/,
  );
  expect(css).toMatch(
    /\.sub \.lm,\n\.acct \.lm \{[^}]*width: 11px;[^}]*height: 11px;[^}]*opacity: 0\.55;/,
  );
  // a failure's reason stays 13px ink-2
  expect(css).toMatch(
    /\.st small \{[^}]*font-size: 13px;[^}]*color: var\(--color-ink-2\);/,
  );
});

test("a panel's items share one set of columns, so every row's states line up whatever its time's width", () => {
  // the formatter may wrap a long value over lines; the value is what counts
  const columns = (text: string, selector: string) =>
    new RegExp(
      `(?:^|\\n)\\s*${selector.replace(".", "\\.")} \\{[^}]*grid-template-columns: ([^;]*);`,
    )
      .exec(text)?.[1]
      ?.replace(/\s+/g, " ")
      .replace(/\( /g, "(")
      .replace(/,? \)/g, ")");
  // the list owns the tracks; the time's track starts at its text's width, and the pull request's takes free space before it, up to 500px
  expect(columns(css, ".bl")).toBe(
    "292px minmax(0, 500px) 96px 190px minmax(max-content, 1fr)",
  );
  // each item is a subgrid of the list's, never a grid with its own tracks
  expect(columns(css, ".bi")).toBe("subgrid");
  expect(css).toMatch(/(?:^|\n)\.bi \{[^}]*grid-column: 1 \/ -1;/);
  const at = css.indexOf("@media (min-width: 908px) and (max-width: 1199px) {");
  expect(at).toBeGreaterThan(-1);
  expect(columns(css.slice(at), ".bl")).toBe(
    "200px minmax(0, 1fr) 84px 170px auto",
  );
  // the desktop tracks never reach a phone, which draws each item as its own three lines
  const phone = css.indexOf("@media (max-width: 907px) {");
  expect(phone).toBeGreaterThan(-1);
  expect(css.slice(phone)).toMatch(/\n {2}\.bl \{\s*display: block;\s*\}/);
});

test("live glyphs breathe, the lookup's glyph turns and skeletons pulse, each from the stylesheet, and reduced motion stops every one", () => {
  expect(css).toMatch(
    /\.ic\.running \{\s*animation: live-run var\(--duration-run\) ease-in-out infinite;/,
  );
  expect(css).toMatch(
    /\.ic\.waiting \{\s*animation: live-wait var\(--duration-wait\) ease-in-out infinite;/,
  );
  expect(css).toMatch(
    /\.ic\.spin \{\s*animation: spin var\(--duration-spin\) linear infinite;/,
  );
  expect(css).toMatch(
    /animation: pulse var\(--duration-pulse\) ease-in-out infinite;/,
  );
  expect(css).toContain("--duration-run: 2000ms;");
  expect(css).toContain("--duration-wait: 3600ms;");
  expect(css).toContain("--duration-spin: 1200ms;");
  expect(css).toContain("--duration-pulse: 1200ms;");
  const reduced =
    /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/.exec(css)?.[0] ??
    "";
  expect(reduced).toMatch(
    /\.ic\.running,\n\s*\.ic\.waiting,\n\s*\.ic\.spin,\n\s*\.sk \{\s*animation: none;/,
  );
  // the panel's height snaps; only its opacity moves
  expect(reduced).toMatch(
    /@keyframes fx-enter--panel \{\s*from \{\s*opacity: 0;\s*\}/,
  );
  expect(reduced).toMatch(
    /@keyframes fx-leave--panel \{\s*to \{\s*opacity: 0;\s*\}/,
  );
});

test("a name's hover chevron sits out of flow, so the mark, the chip and the next idle name keep their places at rest, hovered, focused and open", () => {
  /** The declarations of `selector`'s rule in `text`, as one string. */
  const rule = (text: string, selector: string) =>
    new RegExp(
      `(?:^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`,
    ).exec(text)?.[1] ?? "";
  const block = (query: string) => {
    const at = css.indexOf(`@media ${query} {`);
    expect(at).toBeGreaterThan(-1);
    const end = css.indexOf("\n}\n", at);
    return css.slice(at, end);
  };
  // the button's padding past the name spaces the in-flow chevron from the next item
  const nb = rule(css, ".nb");
  expect(nb).toContain("padding: 2px 6px 2px 8px;");
  expect(nb).toContain("margin: -2px 0 0 -8px;");
  // in a row the mark sits 10px after the name and the chip 12px; in the idle list both 8px, names 28px apart
  expect(rule(css, ".en")).toContain("gap: 10px;");
  expect(rule(css, ".cnt")).toContain("margin: -1px 0 0 2px;");
  // the 8px is for wide screens with a hovering fine pointer only: touch, a phone's included, keeps the row's 10px
  expect(rule(css, ".idl .en")).not.toMatch(/gap/);
  expect(
    rule(
      block("(min-width: 908px) and (hover: hover) and (pointer: fine)"),
      ".idl .en",
    ),
  ).toContain("gap: 8px;");
  expect(rule(css, ".idl .cnt")).toContain("margin: 0;");
  expect(rule(css, ".names")).toContain("gap: 8px 28px;");

  // with a pointer that hovers, the chevron is placed after the name's last item and takes no room
  const fine = block("(hover: hover) and (pointer: fine)");
  const en = rule(fine, ".en");
  expect(en).toContain("position: relative;");
  expect(en).toContain("width: fit-content;");
  // with the chevron out of flow that padding is drawn, not spaced: every gap after it starts at the name
  expect(rule(fine, ".nb")).toContain("margin-right: -6px;");
  const rest = rule(fine, ".nb .ic");
  expect(rest).toContain("position: absolute;");
  expect(rest).toContain("left: calc(100% + 6px);");
  expect(rest).toContain("opacity: 0;");
  expect(rest).toContain("top: calc(0.5lh - 7px);");
  // a mark, not a target: hidden or shown it takes neither click nor hover past the button's own box
  expect(rest).toContain("pointer-events: none;");
  const idleIc = rule(fine, ".idl .nb .ic");
  expect(idleIc).toContain("margin-block: auto;");
  expect(rest).not.toMatch(/width|margin-left/);
  // its 20px overhang fits a row's 24px column gap; where the gap is 16px a full name cell stops 8px short
  const mid = block("(min-width: 908px) and (max-width: 1199px)");
  expect(rule(mid, ".grid")).toContain("column-gap: 16px;");
  expect(mid).toMatch(
    /@media \(hover: hover\) and \(pointer: fine\) \{\s*\.env \.en \{\s*max-width: calc\(100% - 8px\);/,
  );
  const shown =
    /\.nb:hover \.ic,\s*\.nb:focus-visible \.ic,\s*\.nb\.open \.ic \{([^}]*)\}/.exec(
      fine,
    )?.[1];
  expect(shown).toContain("opacity: 1;");

  // no rule keyed on the button's hover, focus or open state changes a box: only paint moves
  const stateRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
    ([, selector]) =>
      /\.nb(?::hover|:focus-visible|\.open)/.test(selector ?? ""),
  );
  expect(stateRules.length).toBeGreaterThanOrEqual(3);
  for (const [, selector, body] of stateRules) {
    const props = [...(body ?? "").matchAll(/([a-z-]+):/g)].map((m) => m[1]);
    expect({ selector: selector?.trim(), props }).toEqual({
      selector: selector?.trim(),
      props: props.filter((p) =>
        ["opacity", "transform", "background", "color"].includes(p ?? ""),
      ),
    });
  }

  // a phone, which has no hover, always shows it in its own room after the name
  const narrow = block("(max-width: 907px)");
  const phone = rule(narrow, ".nb .ic");
  expect(phone).toContain("opacity: 1;");
  expect(phone).toContain("position: static;");
  // and the button's padding spaces it again, a narrow window with a fine pointer included
  expect(rule(narrow, ".nb")).toContain("margin-right: 0;");
});

test("live glyphs keep one beat per state: a glyph made later starts where one made earlier already is", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    for (const [live, period] of [
      ["running", 2_000],
      ["waiting", 3_600],
    ] as const) {
      // where a glyph is in its cycle `ran` ms after it was made
      const phase = (el: SVGElement, ran: number) => {
        const delay = Number.parseFloat(el.style.animationDelay);
        expect(delay).toBeLessThanOrEqual(0);
        expect(delay).toBeGreaterThan(-period);
        return (-delay + ran) % period;
      };
      const first = icon("play", undefined, live);
      vi.advanceTimersByTime(5_300);
      const later = icon("clock", undefined, live);
      expect(phase(later, 0)).toBeCloseTo(phase(first, 5_300));
    }
    // only the run states share a beat
    expect(icon("refresh", undefined, "spin").style.animationDelay).toBe("");
    expect(icon("check").style.animationDelay).toBe("");
    // a paused glyph would fall off the beat a glyph made later joins
    expect(css).not.toMatch(/\[data-hidden\] \.ic\.(running|waiting)/);
  } finally {
    vi.useRealTimers();
  }
});

test("the panel opens in 200ms and closes in 150ms on its height and opacity, and the chip's hover is gated to a pointer that hovers", () => {
  expect(css).toMatch(
    /\.pnw\[data-fx-enter\] \{\s*animation: fx-enter--panel var\(--duration-enter\) var\(--ease-out\);/,
  );
  expect(css).toMatch(
    /\.pnw\[data-fx-leave\] \{\s*animation: fx-leave--panel var\(--duration-fade\) var\(--ease-out\) forwards;/,
  );
  expect(css).toContain("--duration-enter: 200ms;");
  expect(css).toContain("--duration-fade: 150ms;");
  expect(css).toMatch(/@media \(hover: hover\) \{\s*\.cnt:hover \{/);
  expect(css).toMatch(
    /\.cnt\[aria-expanded="true"\] \{\s*background: var\(--color-line\);/,
  );
});
