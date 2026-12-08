// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { AgentRow, EnvironmentRow } from "./model.js";
import { overview } from "./overview.js";
import type { Credential } from "./subscriptions.js";
import { environmentsView, h, loginView, subscriptionsView } from "./view.js";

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

function render(envs: EnvironmentRow[], agents: AgentRow[], offline = false) {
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

test("a PM that is not set reads Not set; running rows carry no button; idle is a count and a line of names", () => {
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
  expect(labels).toEqual(["Running1", "Idle2"]);
  expect(page.querySelector(".names")?.textContent).toBe("i1i2");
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
  const axis = [...page.querySelectorAll(".axis")][0];
  expect(
    [...(axis?.querySelectorAll("i") ?? [])].map((s) => s.textContent),
  ).toEqual(["07:00", "08:00", "09:00", "10:00", "Now"]);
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
  limitedUntil: null,
  outOfCredit: false,
  position: null,
  usage: null,
  ...over,
});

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

test("each row has a handle named with its name and place, and nothing shows a weight, a rank word or a stepper", () => {
  const page = subs([
    sub("default (hi@)"),
    sub("proton"),
    { ...sub("api-key"), kind: "api-key" },
  ]);
  expect(
    [...page.querySelectorAll(".grip")].map((g) =>
      g.getAttribute("aria-label"),
    ),
  ).toEqual([
    "Move default (hi@), position 1 of 3",
    "Move proton, position 2 of 3",
    "Move API key, position 3 of 3",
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

test("the switch sits on the top row only, as a labelled switch that says whether it is on", () => {
  const on = subs([sub("a"), sub("b")], true);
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
  expect(
    subs([sub("a")], false)
      .querySelector('[role="switch"]')
      ?.getAttribute("aria-checked"),
  ).toBe("false");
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

test("an API key has no meters, and a limited subscription says until when", () => {
  const until = new Date(2026, 11, 7, 2, 10).toISOString();
  const page = subs([
    sub("work", { limitedUntil: until }),
    { ...sub("api-key"), kind: "api-key", outOfCredit: true },
  ]);
  expect(page.querySelector('[data-name="api-key"] [role="meter"]')).toBeNull();
  expect(page.querySelector('[data-name="api-key"]')?.textContent).toContain(
    "Out of credit",
  );
  expect(page.querySelector('[data-name="work"]')?.textContent).toContain(
    "Limited until Mon 7 Dec 02:10",
  );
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

test("the handle takes no page scroll, and the text rules keep to the design", () => {
  expect(css).toMatch(/\.grip \{[^}]*touch-action: none/);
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
