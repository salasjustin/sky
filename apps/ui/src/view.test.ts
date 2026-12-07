// @vitest-environment happy-dom
import { expect, test } from "vitest";
import {
  type AgentRow,
  type EnvironmentRow,
  overview,
  trackStatus,
} from "./model.js";
import { environmentsView, h } from "./view.js";

const NOW = new Date(2026, 11, 6, 10, 44, 12).getTime();
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const env = (name: string, owner: string | null = null): EnvironmentRow => ({
  id: `env_${name}`,
  name,
  status: "ready",
  owner,
  createdAt: ago(9e9),
});

function render(envs: EnvironmentRow[], agents: AgentRow[], offline = false) {
  const view = overview(envs, agents, {
    now: NOW,
    offlineAt: offline ? NOW : undefined,
    seen: trackStatus(new Map(), envs, NOW),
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
    createdAt: ago(90 * MIN),
    lastEventAt: ago(42 * MIN),
    endedAt: null,
  },
};

test("a waiting item is a row with its name, PM, state, message, lane and one Copy message button", () => {
  const page = render([env("a", "Pia")], [waiting]);
  const row = page.querySelector('[data-env="env_a"]');
  expect(row?.querySelector(".nm")?.textContent).toBe("a");
  expect(row?.querySelector(".pm-d")?.textContent).toBe("Pia");
  expect(row?.querySelector(".pm-m")?.textContent).toBe("PM Pia");
  expect(row?.querySelector(".st b")?.textContent).toBe(
    "Waiting on an approval, 42 minutes",
  );
  expect(row?.querySelector(".msg")?.textContent).toContain(
    "Pia, a has waited",
  );
  const buttons = row?.querySelectorAll("button") ?? [];
  expect([...buttons].map((b) => b.textContent)).toEqual(["Copy message"]);
});

test("the lane marks running, then waiting on the PM, up to the Now line, in a four-hour window", () => {
  const page = render([env("a")], [waiting]);
  const lane = page.querySelector('[data-env="env_a"] .tr') as HTMLElement;
  const bars = [...lane.querySelectorAll<HTMLElement>(".bar")];
  expect(bars.map((b) => b.className)).toEqual(["bar run", "bar wt"]);
  // 90 minutes ago of 240 is 62.5% in, and the wait starts 42 minutes ago, at 82.5%
  expect(bars[0]?.style.left).toBe("62.50%");
  expect(bars[1]?.style.left).toBe("82.50%");
  expect(lane.querySelector(".now")).not.toBeNull();
  // hour lines for the whole hours inside the window
  expect(lane.querySelectorAll(".tick").length).toBe(4);
  const axis = [...page.querySelectorAll(".ax span")].map((s) => s.textContent);
  expect(axis).toEqual(["07:00", "08:00", "09:00", "10:00", "Now"]);
});

test("offline, the lane's Now line is dashed and the axis ends on the time", () => {
  const page = render([env("a")], [waiting], true);
  expect(page.querySelector(".now")?.className).toBe("now off");
  expect(page.querySelector(".ax .end")?.textContent).toBe("10:44");
});

test("the legend names the six marks", () => {
  const page = render([env("a")], []);
  expect(
    [...page.querySelectorAll(".lg span")].map((s) => s.textContent),
  ).toEqual([
    "Running",
    "Waiting on the PM",
    "Failed",
    "No progress",
    "Provisioning",
    "Finished",
  ]);
});

test("API text is never parsed as markup", () => {
  const name = "<img src=x onerror=alert(1)>";
  const page = render(
    [env(name, "<b>Pia</b>")],
    [{ ...waiting, envId: `env_${name}` }],
  );
  expect(page.querySelector("img")).toBeNull();
  expect(page.querySelector(".nm")?.textContent).toBe(name);
  expect(page.querySelector(".pm-d")?.textContent).toBe("<b>Pia</b>");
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
