// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { AgentRow, EnvironmentRow } from "./model.js";
import { overview } from "./overview.js";
import type { Credential } from "./subscriptions.js";
import {
  type EnvView,
  environmentsView,
  h,
  loginView,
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
    [...(row?.querySelectorAll("button") ?? [])].map((b) => b.textContent),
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
  expect(row?.querySelector("button")).toBeNull();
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

function subs(rows: Credential[], exhaustFirst = true) {
  return subscriptionsView({
    rows,
    exhaustFirst,
    now: NOW,
    rowFeedback: null,
    switchFeedback: { kind: "none" },
    onToggle: () => {},
    onUndo: () => {},
    onRetry: () => {},
    onRetrySwitch: () => {},
  });
}

test("each row has a handle named with its name and its place in its group, and nothing shows a weight, a rank word or a stepper", () => {
  const page = subs([
    sub("default (hi@)"),
    sub("proton", { email: "salasjustin@proton.me" }),
    apiKey("api-key"),
    apiKey("api-key:work", { email: "justin@better.giving" }),
  ]);
  expect(
    [...page.querySelectorAll(".grip")].map((g) =>
      g.getAttribute("aria-label"),
    ),
  ).toEqual([
    "Move default (hi@), position 1 of 2",
    "Move salasjustin@proton.me, position 2 of 2",
    "Move API key, position 1 of 2",
    "Move API key justin@better.giving, position 2 of 2",
  ]);
  const text = page.textContent ?? "";
  for (const gone of [
    "Weight",
    "1st",
    "2nd",
    "Last",
    "Save weights",
    "Use first",
    "Cancel",
  ])
    expect(text).not.toContain(gone);
  expect(page.querySelector(".step, .sv")).toBeNull();
});

test("a row is named by its account's email, else by its name", () => {
  const page = subs([
    sub("default", { email: "justin@better.giving" }),
    sub("proton"),
  ]);
  expect(page.querySelector('[data-name="default"] .nm')?.textContent).toBe(
    "justin@better.giving",
  );
  expect(page.querySelector('[data-name="proton"] .nm')?.textContent).toBe(
    "proton",
  );
});

test("API keys sit in their own list under an API keys header that says when they are used, each tagged API key, with no meters", () => {
  const page = subs([
    sub("a"),
    apiKey("api-key", { email: "hi@justinsalas.dev", outOfCredit: true }),
    apiKey("api-key:b", { email: "justin@better.giving" }),
  ]);
  const lists = [...page.querySelectorAll(".slist")];
  expect(lists).toHaveLength(2);
  expect(
    [...(lists[1]?.querySelectorAll(".srow") ?? [])].map((r) =>
      r.getAttribute("data-name"),
    ),
  ).toEqual(["api-key", "api-key:b"]);
  const header = page.querySelector(".grp");
  expect(header?.textContent).toBe(
    "API keysUsed only when every subscription is out",
  );
  // the header sits between the two lists
  expect(header?.previousElementSibling).toBe(lists[0]);
  const row = page.querySelector('[data-name="api-key"]');
  expect(row?.querySelector(".nm")?.textContent).toBe(
    "hi@justinsalas.devAPI key",
  );
  expect(row?.querySelector(".tag")?.textContent).toBe("API key");
  expect(row?.querySelector('[role="meter"]')).toBeNull();
  expect(row?.querySelector(":scope > .stt")?.textContent).toBe(
    "Out of credit",
  );
  expect(
    page.querySelector('[data-name="api-key:b"] > .stt')?.textContent,
  ).toBe("Available");
  expect(page.textContent).not.toMatch(/balance/i);
});

test("an API key with no email shows its own name beside the tag, never API key twice", () => {
  const page = subs([sub("a"), apiKey("api-key"), apiKey("api-key:backup")]);
  expect(page.querySelector('[data-name="api-key"] .nm')?.textContent).toBe(
    "DefaultAPI key",
  );
  expect(
    page.querySelector('[data-name="api-key:backup"] .nm')?.textContent,
  ).toBe("backupAPI key");
});

test("with no API keys there is no API keys header", () => {
  expect(subs([sub("a")]).querySelector(".grp")).toBeNull();
});

test("the switch sits on the top row only, as a labelled switch that says whether it is on", () => {
  const on = subs([sub("a"), sub("b"), apiKey("api-key")], true);
  const switches = on.querySelectorAll('[role="switch"]');
  expect(switches).toHaveLength(1);
  expect(
    on
      .querySelector('[data-name="a"] [role="switch"]')
      ?.getAttribute("aria-checked"),
  ).toBe("true");
  expect(on.querySelector('[role="switch"]')?.textContent).toBe(
    "Use up before the others",
  );
  expect(on.querySelector(".sx")?.textContent).toBe(
    "Used until it's limited, then the next",
  );
  expect(
    subs([sub("a")], false)
      .querySelector('[role="switch"]')
      ?.getAttribute("aria-checked"),
  ).toBe("false");
});

test("a meter reads the time left and the share used above a single-ink bar drawn by a clip, then when it resets", () => {
  const page = subs([
    sub("a", {
      usage: {
        fiveHour: {
          utilization: 0.74,
          resetsAt: new Date(NOW + 72 * MIN).toISOString(),
        },
        sevenDay: {
          utilization: 0.38,
          resetsAt: new Date(
            NOW + (5 * 24 * 60 + 3 * 60 + 10) * MIN,
          ).toISOString(),
        },
      },
    }),
  ]);
  const five = page.querySelector(".m5");
  expect(five?.querySelector(".left")?.textContent).toBe("1h 12m left");
  expect(five?.querySelector(".pc")?.textContent).toBe("74% used");
  expect(five?.querySelector(".rs")?.textContent).toBe(
    `Resets ${new Date(NOW + 72 * MIN).getHours().toString().padStart(2, "0")}:${new Date(NOW + 72 * MIN).getMinutes().toString().padStart(2, "0")}`,
  );
  const fill = five?.querySelector<HTMLElement>(".meter i");
  expect(fill?.style.getPropertyValue("clip-path")).toBe(
    "inset(0 26% 0 0 round 4px)",
  );
  expect(fill?.style.width).toBe("");
  expect(
    five?.querySelector('[role="meter"]')?.getAttribute("aria-valuenow"),
  ).toBe("74");
  expect(page.querySelector(".m7 .left")?.textContent).toBe("5d 3h left");
});

test("a meter with no reading has no value, and says so in words", () => {
  const page = subs([sub("work")]);
  const meters = [...page.querySelectorAll('[role="meter"]')];
  expect(meters).toHaveLength(2);
  for (const meter of meters) {
    expect(meter.hasAttribute("aria-valuenow")).toBe(false);
    expect(meter.getAttribute("aria-valuetext")).toBe("No reading yet");
  }
});

test("a limited subscription shows Limited, the time left and when it is back as separate pieces, with no dot between them", () => {
  const until = NOW + 42 * MIN;
  const page = subs([
    sub("work", { limitedUntil: new Date(until).toISOString() }),
  ]);
  const status = page.querySelector('[data-name="work"] > .stt');
  expect(status?.className).toContain("wait");
  expect(status?.querySelector("b")?.textContent).toBe("Limited");
  expect(status?.querySelector(".rem")?.textContent).toBe("42m left");
  const back = new Date(until);
  expect(status?.querySelector("small")?.textContent).toBe(
    `Back at ${String(back.getHours()).padStart(2, "0")}:${String(back.getMinutes()).padStart(2, "0")}`,
  );
  expect(page.textContent).not.toMatch(/[·•]/);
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
  expect(block).toContain("white-space: normal");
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
        "none",
      ]).toContain(part.trim().split(/\s+/)[0]);
  const frames = keyframes(css);
  expect(frames.length).toBeGreaterThan(0);
  // the two heights the spec opens (banner, Saved and Undo) ride a grid row; the icon morph unblurs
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
